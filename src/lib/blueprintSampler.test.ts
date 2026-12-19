import { describe, expect, it } from "vitest";
import { blueprint } from "./blueprint";
import { selectBlueprint, samplingCells, taskWeight } from "./blueprintSampler";
import { eligibleCombinations, objectives } from "../data/curriculum";
import { focusCombinations } from "./studyFocus";

function seeded(seed: number) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
}

function checkBlueprint(shares: Record<string, number>) {
  for (const axis of [blueprint.physicianActivities, blueprint.careDimensions, blueprint.disciplines]) {
    for (const [key, target] of Object.entries(axis)) {
      expect(Math.abs(shares[key] - target), key).toBeLessThanOrEqual(0.01);
    }
  }
  for (const [activity, a] of Object.entries(blueprint.physicianActivities)) {
    for (const [care, c] of Object.entries(blueprint.careDimensions)) {
      const pair = activity + "/" + care;
      expect(Math.abs(shares[pair] - a * c), pair).toBeLessThanOrEqual(0.01);
    }
  }
}

describe("blueprint sampling", () => {
  it("counts each eligible cell once per objective and uses the approved priorities", () => {
    const { veryHigh, high, lower } = blueprint.objectiveTiers;
    const cells = samplingCells(eligibleCombinations);
    expect(cells).toHaveLength(96);
    expect(cells.reduce((s, c) => s + c.mass, 0)).toBeCloseTo(1, 10);
    for (const o of objectives) {
      const priority = o.role !== "expert" ? 0.25 : veryHigh.includes(o.id) ? 3 :
        high.includes(o.id) ? 2 : lower.includes(o.id) ? 0.5 : 1;
      const eligible = cells.filter(c => c.objectives.some(x => x.entries[0].objectiveId === o.id));
      expect(eligible.length).toBeGreaterThan(0);
      for (const cell of eligible) {
        const matches = cell.objectives.filter(x => x.entries[0].objectiveId === o.id);
        expect(matches).toHaveLength(1);
        expect(matches[0].weight).toBe(priority);
      }
    }
    expect(taskWeight("most_likely_diagnosis")).toBe(4);
    expect(taskWeight("disposition_escalation")).toBe(0.25);
    expect(taskWeight("treatment_choice")).toBe(1);
  });

  it("samples all objectives and tasks within blueprint tolerances across 100,000 draws", () => {
    const random = seeded(1729);
    const draws = 100_000;
    const shares: Record<string, number> = {};
    for (let i = 0; i < draws; i++) {
      const { discipline, physicianActivity: a, careDimension: c, mccObjectiveIds: [id], cognitiveTask } =
        selectBlueprint(eligibleCombinations, random).blueprint;
      for (const k of [discipline, a, c, a + "/" + c, id, cognitiveTask]) shares[k] = (shares[k] ?? 0) + 1 / draws;
    }
    checkBlueprint(shares);
    for (const { id } of objectives) expect(shares[id], id).toBeGreaterThan(0);
    for (const task of Object.keys(blueprint.cognitiveTasks)) expect(shares[task], task).toBeGreaterThan(0);
  });

  it("ignores duplicate tasks and clauses when drawing an objective and placement", () => {
    const uneven = new Map(eligibleCombinations);
    for (const [key, entries] of uneven) uneven.set(key, [...entries, entries[0]]);
    const first = seeded(42), second = seeded(42);
    for (let i = 0; i < 20; i++) {
      expect(selectBlueprint(uneven, first).blueprint).toEqual(selectBlueprint(eligibleCombinations, second).blueprint);
    }
  });

  it("preserves study priorities in a discipline focus", () => {
    const focus = focusCombinations({ discipline: "medicine" });
    const cells = samplingCells(focus);
    expect(cells.length).toBeGreaterThan(0);
    for (const { objectives: choices } of cells) {
      for (const { entries, weight } of choices) {
        expect(entries[0].discipline).toBe("medicine");
        expect(weight).toBe(entries[0].baselinePriority);
      }
    }
  });

  it("rejects empty focuses", () => {
    expect(() => selectBlueprint(new Map())).toThrow("No eligible");
  });
});
