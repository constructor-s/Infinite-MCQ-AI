import { describe, expect, it } from "vitest";
import snapshot from "../../curriculum/objectives.json";
import crosswalk from "../../curriculum/crosswalk.json";
import exemplars from "../../curriculum/exemplars.json";
import evaluation from "../../curriculum/evaluation.json";
import calibration from "../../curriculum/practice-calibration.json";
import { assignmentIsEligible } from "../server/questionPrompts";
import { generateQuestionRequestSchema } from "../lib/contracts";
import { blueprint } from "../lib/blueprint";
import { eligibility, objectives, curriculumVersion, eligibleCombinations } from "./curriculum";
import { sourceObjectivesById } from "../server/objectives";

describe("MCC curriculum integrity", () => {
  it("preserves all source IDs, child IDs, metadata and role objectives", () => {
    expect(objectives.filter((o) => o.role === "expert")).toHaveLength(192);
    expect(objectives.filter((o) => o.role !== "expert")).toHaveLength(6);
    expect(new Set(objectives.map((o) => o.id)).size).toBe(198);
    expect(sourceObjectivesById.get("3-1")?.group.id).toBe("Group-3");
    expect(sourceObjectivesById.get("3-2")?.id).not.toBe("3-1");
    expect(snapshot.version).toBe(curriculumVersion);
    expect(crosswalk.curriculumVersion).toBe(curriculumVersion);
    for (const objective of snapshot.objectives) {
      expect(objective.language).toBe("en");
      expect(objective.sourceUrl).toMatch(/^https:\/\/mcc.ca\//);
      expect(objective.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(objective.content).not.toMatch(/Portals login|All Rights Reserved|Thomas Spratt/);
      expect(objective.enablingObjectives.length).toBeGreaterThan(0);
      if (objective.role === "expert") {
        expect(objective.sourceId).toBe(objective.id);
        expect(objective.sourceVersion).toBeTruthy();
      } else {
        expect(objective.identifierKind).toBe("source_url_derived");
        expect(objective.sourceId).toBeNull();
      }
    }
  });

  it("has complete, source-grounded eligibility for every objective and task", () => {
    expect(crosswalk.provenance).toBe("application_authored");
    expect(new Set(eligibility.map((entry) => entry.objectiveId)).size).toBe(objectives.length);
    expect(new Set(eligibility.flatMap((entry) => entry.cognitiveTasks))).toEqual(new Set(Object.keys(blueprint.cognitiveTasks)));
    for (const entry of eligibility) {
      const objective = sourceObjectivesById.get(entry.objectiveId)!;
      expect(objective.enablingObjectives.some((clause) => clause.id === entry.enablingObjectiveId)).toBe(true);
      for (const task of entry.cognitiveTasks) expect(blueprint.cognitiveTasks[task].physicianActivity).toBe(entry.physicianActivity);
    }
    expect(eligibleCombinations.size).toBe(6 * 4 * 4);
    expect(eligibility.some((e) => e.objectiveId === "82" && e.discipline === "medicine")).toBe(false);
    expect(eligibility.some((e) => e.objectiveId === "82" && e.careDimension === "psychosocial")).toBe(false);
    expect(eligibility.some((e) => e.careDimension !== "acute" && e.cognitiveTasks.includes("initial_stabilization"))).toBe(false);
  });

  it("defines valid marginal weights and rotating original exemplars", () => {
    for (const weights of [blueprint.physicianActivities, blueprint.careDimensions, blueprint.disciplines]) expect(Object.values(weights).reduce((sum, value) => sum + value, 0)).toBeCloseTo(1);
    expect(blueprint.physicianActivities.management).toBe(.35);
    expect(Object.keys(blueprint.physicianActivityDefinitions).sort()).toEqual(Object.keys(blueprint.physicianActivities).sort());
    expect(Object.keys(blueprint.careInstructions).sort()).toEqual(Object.keys(blueprint.careDimensions).sort());
    for (const task of Object.keys(blueprint.cognitiveTasks) as (keyof typeof exemplars.tasks)[]) {
      expect(exemplars.tasks[task]).toHaveLength(2);
      expect(exemplars.tasks[task][0].vignette).not.toBe(exemplars.tasks[task][1].vignette);
      for (const example of exemplars.tasks[task]) {
        expect(example.options).toHaveLength(5);
        expect(new Set(example.options).size).toBe(5);
      }
    }
  });

  it("keeps population measures, study design, and measurement eligible within PHELO statistics", () => {
    const entries = eligibility.filter((entry) => entry.objectiveId === "78-2");
    const clauseIds = entries.map((entry) => entry.enablingObjectiveId);
    expect(clauseIds).toEqual(expect.arrayContaining(["enabling-9", "enabling-10", "enabling-16", "enabling-17"]));
    expect(clauseIds).not.toContain("enabling-7");
    expect(clauseIds).not.toContain("enabling-15");
    const dimensions = (n: number) => entries.filter(e => e.enablingObjectiveId === "enabling-" + n)
      .map(e => e.careDimension).sort();
    expect(dimensions(9)).toEqual(["acute", "chronic", "prevention"]);
    expect(dimensions(12)).toEqual(["chronic", "prevention"]);
    expect(dimensions(16)).toEqual(["prevention"]);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        discipline: "phelo",
        physicianActivity: "assessment_diagnosis",
        cognitiveTasks: ["evidence_statistical_interpretation"],
        baselinePriority: 2
      });
    }
  });

  it("keeps infant BRUE in pediatrics and distinguishes chronic evaluation from resuscitation", () => {
    const brue = eligibility.filter(e => e.objectiveId === "104-1");
    expect(new Set(brue.map(e => e.discipline))).toEqual(new Set(["pediatrics"]));
    for (const id of ["45", "79-1", "22-3"]) {
      const chronic = eligibility.filter(e => e.objectiveId === id && e.careDimension === "chronic");
      expect(chronic.flatMap(e => e.cognitiveTasks)).toContain("diagnostic_investigation");
      expect(chronic.flatMap(e => e.cognitiveTasks)).not.toContain("initial_stabilization");
    }
    const aki = eligibility.filter(e => e.objectiveId === "89-1");
    expect(new Set(aki.map(e => e.discipline))).toEqual(new Set(["medicine", "pediatrics", "surgery"]));
  });

  it("uses the decision supported by the source clause when a keyword suggests a different task", () => {
    const qualityImprovement = eligibility.filter((entry) => entry.objectiveId === "78-12");
    const entries = qualityImprovement.filter((entry) => entry.enablingObjectiveId === "enabling-7");
    expect(new Set(entries.map(e => e.discipline))).toEqual(new Set(Object.keys(blueprint.disciplines)));
    for (const entry of entries) expect(entry).toMatchObject({
      physicianActivity: "professional_behaviours",
      cognitiveTasks: ["patient_safety"]
    });
    expect(qualityImprovement.filter((entry) => entry.cognitiveTasks.includes("evidence_statistical_interpretation"))
      .map((entry) => entry.enablingObjectiveId)).toEqual(["enabling-1"]);
  });

  it("keeps consultation, transitions and confidentiality distinct for the collaborator role", () => {
    const entries = eligibility.filter((entry) => entry.objectiveId === "role:collaborator");
    const hasTask = (clause: string, task: string) => entries.some((entry) =>
      entry.enablingObjectiveId === clause && entry.cognitiveTasks.some((candidate) => candidate === task));
    expect(hasTask("enabling-9", "disposition_escalation")).toBe(true);
    expect(hasTask("enabling-20", "patient_safety")).toBe(true);
    expect(hasTask("enabling-23", "confidentiality")).toBe(true);
  });

  it("retains both injury and neurologic death clauses without renumbering the original IDs", () => {
    const clauses = sourceObjectivesById.get("109-10")!.enablingObjectives;
    expect(clauses.find(c => c.id === "enabling-2")?.text).toContain("brain perfusion scan");
    expect(clauses.find(c => c.id === "enabling-16")?.text).toContain("management of concussion");
    expect(eligibility.some(e => e.objectiveId === "109-10" && e.enablingObjectiveId === "enabling-14" &&
      e.cognitiveTasks.includes("initial_stabilization"))).toBe(true);
  });

  it("keeps clinical diagnosis and treatment distinct from unsupported placements", () => {
    const tasks = (id: string, clause?: number) => new Set(eligibility
      .filter(e => e.objectiveId === id && (!clause || e.enablingObjectiveId === "enabling-" + clause))
      .flatMap(e => e.cognitiveTasks));
    for (const id of blueprint.objectiveTiers.veryHigh.filter(id => id !== "105"))
      expect(tasks(id), id).toContain("most_likely_diagnosis");
    expect(tasks("105")).toContain("risk_stratification");
    expect(tasks("58-2", 8)).toEqual(new Set(["treatment_choice"]));
    expect(tasks("112", 15)).toEqual(new Set(["patient_counselling"]));
    expect(tasks("27-3", 9)).toContain("long_term_management");
    expect(eligibility.some(e => e.objectiveId === "107-1" && e.discipline === "psychiatry" &&
      e.enablingObjectiveId === "enabling-4")).toBe(false);
  });

  it("reserves valid offline cases spanning every blueprint axis and records all 55 reference structures", () => {
    const cases = evaluation.cases.map((item) => generateQuestionRequestSchema.parse(item.request));
    for (const input of cases) expect(assignmentIsEligible(input)).toBe(true);
    expect(new Set(cases.map((input) => input.blueprint.discipline)).size).toBe(6);
    expect(new Set(cases.map((input) => input.blueprint.physicianActivity)).size).toBe(4);
    expect(new Set(cases.map((input) => input.blueprint.careDimension)).size).toBe(4);
    expect(calibration.items.map((item) => item.questionNumber)).toEqual(Array.from({ length: 55 }, (_, i) => i + 1));
  });
});
