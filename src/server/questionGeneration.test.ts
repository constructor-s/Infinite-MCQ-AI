import { afterEach, describe, expect, it, vi } from "vitest";
import { clinicalQuestionSchema, generateQuestionRequestSchema, generatedQuestionSchema, type ClinicalQuestion, type GenerateQuestionRequest, type GeneratedQuestion } from "../lib/contracts";
import { blueprint, PROMPT_VERSION } from "../lib/blueprint";
import { draftContent, finalContent } from "../test/questionContent";
import { makeQuestion } from "../test/fixtures";
import { generateQuestion, GenerationError, makePrompt, validateQuestionQuality as validateRoleQuestionQuality, GENERATION_DEADLINE_MS, REVIEW_DEADLINE_MS, type GenerationTrace } from "./questionGeneration";
import { shuffleQuestionOptions } from "../lib/shuffleQuestion";
import { eligibility } from "../data/curriculum";
import { sourceObjectivesById } from "./objectives";
import { questionDraftSchema, questionCoreContent, readQuestionDraft } from "./questionDraft";
import { optionLengthIssue } from "./questionOptions";
import { assignmentIsEligible, alignmentIssue } from "./questionPrompts";
import { type ClinicalReview } from "./questionReview";
import { answerQuestionFollowUp } from "./questionFollowUp";
import lengthRegression from "../test/fixtures/long-capacity-answer.json";
import distractorRegression from "../test/fixtures/obvious-communication-distractors.json";
import { presetBlueprintTagsSchema } from "../lib/blueprint";
import exemplars from "../../curriculum/exemplars.json";

const { generateContent } = vi.hoisted(() => ({ generateContent: vi.fn() }));
vi.mock("@google/genai", async () => ({ ...await vi.importActual("@google/genai"), GoogleGenAI: class { models = { generateContent }; } }));
afterEach(() => { generateContent.mockReset(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

function request(): GenerateQuestionRequest & { blueprint: import("../lib/blueprint").PresetBlueprintTags } {
  const entry = eligibility.find((e) => e.objectiveId === "14" && e.physicianActivity === "management" && e.careDimension === "acute")!;
  return { topicId: "mcc.14", model: "gemini-3.5-flash-lite", avoidSignatures: [], enablingObjectiveId: entry.enablingObjectiveId,
    blueprint: { discipline: entry.discipline, physicianActivity: entry.physicianActivity, careDimension: entry.careDimension, cognitiveTask: entry.cognitiveTasks[0], mccObjectiveIds: ["14"] } };
}

function generated(): GeneratedQuestion & { blueprint: import("../lib/blueprint").PresetBlueprintTags } {
  const { id: _id, topicId: _topicId, topicTitle: _topicTitle, category: _category, model: _model, generatedAt: _generatedAt, schemaVersion: _schemaVersion, ...question } = makeQuestion();
  return { ...question, blueprint: presetBlueprintTagsSchema.parse(question.blueprint) };
}

type ReviewOptions = {
  clinical?: Partial<ClinicalReview> | "malformed" | "unavailable";
  disagree?: boolean;
  grounding?: object;
  revisionError?: Error;
  refined?: GeneratedQuestion;
  malformedRefinement?: boolean;
  rawRefined?: unknown;
};
const giveaway = { kind: "answer_giveaway" as const, evidence: "One option uniquely bundles detailed care.", correction: "Compare equivalent dispositions." };
const correctness = { kind: "clinical_error" as const, evidence: "The intended action contradicts the supplied ECG finding.", correction: "Correct the action to agree with the ECG." };

function validateQuestionQuality(question: GeneratedQuestion, avoid: string[], assignment = question.blueprint) {
  const issues = validateRoleQuestionQuality(finalContent(question), avoid, assignment);
  if (issues.length) throw new GenerationError(issues[0].code, issues[0].message);
  return issues;
}

function reviewProvider(candidates: GeneratedQuestion[], options: ReviewOptions = {}) {
  let round = 0;
  generateContent.mockImplementation(async (arg) => {
    const prompt = JSON.parse(arg.contents);
    if (prompt.draft && prompt.reviewFeedback) {
      if (options.revisionError) throw options.revisionError;
      if (options.malformedRefinement) return { text: "PRIVATE_MODEL_CONTENT_test-key" };
      if (options.rawRefined !== undefined) return { text: JSON.stringify(options.rawRefined) };
      return { text: JSON.stringify(finalContent(options.refined ?? candidates[Math.min(round, candidates.length - 1)])) };
    }
    if (!prompt.question) {
      round += 1;
      return { text: JSON.stringify(draftContent(candidates[Math.min(round - 1, candidates.length - 1)])) };
    }
    const override = options.clinical;
    if (override === "unavailable") throw new Error("Reviewer unavailable");
    if (override === "malformed") return { text: "{}" };
    const candidate = candidates[Math.min(round - 1, candidates.length - 1)];
    const answerText = candidate.options.find((o) => o.id === candidate.correctOptionId)!.text;
    const alternativeText = prompt.question.options.find((text: string) => text !== answerText);
    const independentlySolvedAnswer = options.disagree ? alternativeText : answerText;
    return {
      text: JSON.stringify({ independentAnswerText: independentlySolvedAnswer, choiceStatus: "matched",
        answerText: independentlySolvedAnswer, strongestAlternativeText: options.disagree ? answerText : alternativeText,
        decisiveCaseFact: candidate.vignette.slice(0, 300), calculation: null, corrections: [], advisories: [], ...override }),
      ...(options.grounding ? { candidates: [{ groundingMetadata: options.grounding }] } : {})
    };
  });
}

describe("question generation safeguards", () => {
  it("generates custom questions with the saved objective verbatim and no preset task", async () => {
    const customGoal = { discipline: "custom" as const, goalId: crypto.randomUUID(),
      originalGoal: "Hyponatremia", objective: "Distinguish causes of hyponatremia and choose initial treatment." };
    const input: GenerateQuestionRequest = { ...request(), topicId: `custom:${customGoal.goalId}`,
      enablingObjectiveId: "", customGoal,
      blueprint: { discipline: "custom", physicianActivity: "", careDimension: "", cognitiveTask: "", mccObjectiveIds: [] } };
    reviewProvider([generated()]);
    const result = await generateQuestion(input, "test-key");
    expect(result).toMatchObject({ topicId: input.topicId, topicTitle: customGoal.originalGoal,
      category: "custom", enablingObjectiveId: "", blueprint: input.blueprint });
    for (const [arg] of generateContent.mock.calls) {
      const prompt = JSON.parse(arg.contents);
      const context = prompt.context ?? prompt;
      expect(context.objective).toBe(customGoal.objective);
      expect(context.taskInstruction).toBe("");
      expect(context.careInstruction).toBe("");
      expect(context).not.toHaveProperty("activityDefinition");
    }
    expect(JSON.parse(generateContent.mock.calls[0][0].contents).answerInstruction).toContain("weave exactly one brief, plausible detail into the vignette");
    expect(generateContent.mock.calls[1][0].config.systemInstruction).not.toContain("objective alignment");
    expect(generateContent.mock.calls[1][0].config.systemInstruction).toContain("Check whether one brief vignette detail makes a competing option initially tempting");
    expect(generateContent.mock.calls[2][0].config.systemInstruction).toContain("check the final vignette and choices for exactly one brief, plausible detail");
    await expect(generateQuestion({ ...input, customGoal: undefined }, "test-key")).rejects.toThrow(/eligible/);
    await expect(generateQuestion({ ...input, topicId: "custom:another" }, "test-key")).rejects.toThrow(/eligible/);
  });

  it.each(["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-4-hydrogen"] as const)("uses selected candidate model %s and Flash-Lite reviewers with LOW thinking", async (model) => {
    const input = { ...request(), model };
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }]);
    const result = await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(generateContent.mock.calls.map(([arg]) => arg.model)).toEqual([model, "gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
    expect(generateContent.mock.calls.map(([arg]) => arg.config.thinkingConfig.thinkingLevel)).toEqual(["LOW", "LOW", "LOW"]);
    expect(result.model).toBe(model);
    expect(generateContent.mock.calls.map(([arg]) => arg.config.tools)).toEqual([
      undefined,
      [{ googleSearch: {} }, { codeExecution: {} }],
      undefined
    ]);
    expect(generateContent.mock.calls.map(([arg]) => arg.config.thinkingConfig.thinkingLevel)).toEqual(["LOW", "LOW", "LOW"]);
  });

  it("carries the official definitions and question-writing guidance through all preset generation stages", async () => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }]);
    await generateQuestion(input, "test-key");
    const careInstruction = blueprint.careInstructions[input.blueprint.careDimension];
    const [careDefinition, careGuidance] = careInstruction.split("\n\nQuestion-writing guidance\n");
    expect(careDefinition).toMatch(/^Acute: brief episode of illness/);
    expect(careGuidance).toContain("supply the timing or change that drives the decision");
    for (const [arg] of generateContent.mock.calls) {
      const prompt = JSON.parse(arg.contents);
      const context = prompt.context ?? prompt;
      expect(context.activityDefinition).toBe(blueprint.physicianActivityDefinitions[input.blueprint.physicianActivity]);
      expect(context.activityInstruction).toContain("plan, organize or provide safe and effective care");
      expect(context.optionInstruction).toContain("different kinds of actions");
      expect(context.careInstruction).toBe(careInstruction);
    }
  });

  it("sends the vignette, stem and labeled option text before the actual follow-up conversation", async () => {
    const question = makeQuestion();
    generateContent.mockResolvedValue({ text: "A concise answer." });
    await answerQuestionFollowUp({ model: "gemini-3.8-flash", question, messages: [{ role: "user", text: "Why?" }] }, "test-key");
    expect(generateContent.mock.calls[0][0].contents).toEqual([
      { role: "user", parts: [{ text: `Vignette:\n${question.vignette}\n\nQuestion:\n${question.stem}\n\nOptions:\n${question.options.map(({ id, text }) => `${id}. ${text}`).join("\n")}` }] },
      { role: "user", parts: [{ text: "Why?" }] }
    ]);
  });

  it.each(["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-4-hydrogen"] as const)("uses the selected follow-up model %s with LOW thinking, web search and code execution", async (model) => {
    generateContent.mockResolvedValue({ text: "The calculated risk is 10%." });
    const result = await answerQuestionFollowUp({ model, question: makeQuestion(), messages: [{ role: "user", text: "How is the risk calculated?" }] }, "test-key");
    expect(result).toBe("The calculated risk is 10%.");
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(generateContent.mock.calls[0][0]).toMatchObject({ model, config: {
      tools: [{ googleSearch: {} }, { codeExecution: {} }], temperature: 0.3,
      thinkingConfig: { thinkingLevel: "LOW" }, httpOptions: { retryOptions: { attempts: 1 } }
    } });
    expect(generateContent.mock.calls[0][0].config).not.toHaveProperty("maxOutputTokens");
    expect(generateContent.mock.calls[0][0].config).not.toHaveProperty("responseJsonSchema");
    expect(generateContent.mock.calls[0][0].config.systemInstruction).toContain("plain text without Markdown");
  });

  it("grounds the prompt in the exact eligible task and enabling objective", () => {
    const entry = eligibility.find((e) => e.objectiveId === "14" && e.physicianActivity === "management")!;
    const input = { topicId: "mcc.14", blueprint: { discipline: entry.discipline, physicianActivity: entry.physicianActivity, careDimension: entry.careDimension, cognitiveTask: entry.cognitiveTasks[0], mccObjectiveIds: ["14"] }, enablingObjectiveId: entry.enablingObjectiveId, model: "gemini-3.5-flash-lite" as const, avoidSignatures: [] };
    const prompt = JSON.parse(makePrompt(input));
    expect(prompt.assignment).toEqual(input.blueprint);
    expect(prompt.objective.enablingObjective).toEqual(sourceObjectivesById.get("14")!.enablingObjectives.find((e) => e.id === input.enablingObjectiveId));
    expect(prompt).not.toHaveProperty("originalStyleExample");
    expect(prompt.formatInstruction).toMatch(/schema/);
    expect(() => makePrompt({ ...input, blueprint: { ...input.blueprint, mccObjectiveIds: ["not-an-objective"] } })).toThrow(/eligible/i);
  });

  it("sends the MCCQE level, strong distractor and review instructions to the provider", async () => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }]);
    const result = await generateQuestion(input, "test-key");
    const prompt = JSON.parse(generateContent.mock.calls[0][0].contents);
    expect(prompt).not.toHaveProperty("difficulty");
    expect(result).not.toHaveProperty("difficulty");
    expect(generateContent.mock.calls[0][0].config.responseJsonSchema.properties).not.toHaveProperty("difficulty");
    expect(generateContent.mock.calls[0][0].config.responseJsonSchema.properties).not.toHaveProperty("blueprint");
    expect(generateContent.mock.calls[2][0].config.responseJsonSchema.properties).not.toHaveProperty("question");
    expect(generateContent.mock.calls[2][0].config.responseJsonSchema.properties.correctAnswer.properties).toHaveProperty("explanation");
    expect(Object.keys(generateContent.mock.calls[0][0].config.responseJsonSchema.properties).sort()).toEqual(["correctAnswer", "distractors", "stem", "vignette"]);
    expect(generateContent.mock.calls[0][0].config.responseJsonSchema.properties.distractors.items.type).toBe("string");
    expect(generateContent.mock.calls.map(([arg]) => arg.config.thinkingConfig.thinkingLevel)).toEqual(["LOW", "LOW", "LOW"]);
    expect(prompt.objective).not.toHaveProperty("content");
    expect(prompt.levelInstruction).toMatch(/graduating medical student entering supervised practice in Canada/);
    expect(prompt.levelInstruction).toMatch(/application of the supplied findings/);
    expect(prompt.levelInstruction).not.toMatch(/numeric|difficulty level/i);
    expect(prompt.answerInstruction).toMatch(/one unambiguously best answer and four distractors/);
    expect(prompt.optionInstruction).toContain("different kinds of actions");
    expect(prompt.answerInstruction).toMatch(/at least one strong distractor/);
    expect(prompt.answerInstruction).toMatch(/specific finding, timing consideration, contraindication or decision priority supplied in the case/);
    expect(prompt.answerInstruction).toContain("weave exactly one brief, plausible detail into the vignette");
    expect(prompt.answerInstruction).toContain("If the detail is omitted, the remaining facts must still justify the same single best answer");
    expect(generateContent.mock.calls[0][0].config.systemInstruction).not.toContain("Include only relevant history");
    expect(JSON.stringify(prompt)).not.toMatch(/shortExplanation|highYieldPearl|vignetteSignature|misconception hint|110%/);
    expect(prompt.answerInstruction).toContain("application measures lengths separately");
    expect(prompt.answerInstruction).toContain("one specific mistaken fact");
    expect(prompt.qualityInstruction).toMatch(/If both remain defensible, revise the case, stem or options/);
    expect(prompt.qualityInstruction).toMatch(/Do not create difficulty by omitting necessary information/);
    expect(result.promptVersion).toBe(PROMPT_VERSION);
    const core = readQuestionDraft(questionDraftSchema.parse(draftContent(result)));
    expect(core.distractors.every((option) => typeof option === "string")).toBe(true);
  });

  it("preserves five unique choices and a single correct-option identifier in the schema", () => {
    const question = generated();
    expect(generatedQuestionSchema.safeParse(question).success).toBe(true);
    expect(generatedQuestionSchema.safeParse({ ...question, options: question.options.slice(0, 4) }).success).toBe(false);
    expect(generatedQuestionSchema.safeParse({ ...question, correctOptionId: ["A", "B"] }).success).toBe(false);
    expect(generatedQuestionSchema.safeParse({ ...question, options: [...question.options.slice(0, 4), question.options[0]] }).success).toBe(false);
  });

  it("accepts questions and requests without difficulty and strips legacy difficulty", () => {
    const input = request();
    const question = makeQuestion();
    const generatedQuestion = generated();
    expect(generateQuestionRequestSchema.parse(input)).toEqual(input);
    expect(generateQuestionRequestSchema.parse({ ...input, difficulty: 3 })).toEqual(input);
    expect(clinicalQuestionSchema.parse(question)).toEqual(question);
    expect(clinicalQuestionSchema.parse({ ...question, difficulty: 3 })).toEqual(question);
    const parsed = generatedQuestionSchema.parse(generatedQuestion);
    expect(parsed).not.toHaveProperty("difficulty");
    expect(generatedQuestionSchema.parse({ ...generatedQuestion, difficulty: 3 })).toEqual(parsed);
  });

  it("rejects a duplicate vignette signature", () => {
    const question = generated();
    expect(() => validateQuestionQuality(question, [question.vignetteSignature])).toThrow(GenerationError);
  });

  it("rejects a hint that quotes the correct answer", () => {
    const question = generated();
    question.options[1].hint = `The answer is ${question.options[0].text}, which should now be selected.`;
    expect(() => validateQuestionQuality(question, [])).toThrow(/reveals/i);
  });

  it("rejects management disguised as a diagnosis", () => {
    const question = generated();
    question.blueprint = { ...question.blueprint, physicianActivity: "assessment_diagnosis", cognitiveTask: "most_likely_diagnosis" };
    question.stem = "What is the most appropriate next step in management?";
    expect(() => validateQuestionQuality(question, [])).toThrow(/stem|treatment|management/);
    question.stem = "Which diagnosis is most likely?";
    question.options.forEach((o, index) => { o.text = ["Intravenous saline", "Oral aspirin", "Intramuscular epinephrine", "Urgent surgery", "Start antibiotics"][index]; });
    expect(() => validateQuestionQuality(question, [])).toThrow(/options/);
  });

  it("allows next-step diagnostic investigation and professional decisions", () => {
    const question = generated();
    question.blueprint = { ...question.blueprint, physicianActivity: "assessment_diagnosis", cognitiveTask: "diagnostic_investigation" };
    question.options.forEach((o, index) => { o.text = ["Troponin measurement", "Chest radiography", "Echocardiography", "D-dimer assay", "CT pulmonary angiography"][index]; });
    expect(() => validateQuestionQuality(question, [])).not.toThrow();
    question.blueprint = { ...question.blueprint, physicianActivity: "professional_behaviours", cognitiveTask: "confidentiality" };
    question.options.forEach((o, index) => { o.text = ["Seek consent before releasing information", "Release the entire chart", "Contact the employer", "Contact the patient's family", "Make a public statement"][index]; });
    expect(() => validateQuestionQuality(question, [])).not.toThrow();
  });

  it("permits different actions for a general diagnostic next step but compares tests when explicitly asked", () => {
    const tags = { ...request().blueprint, physicianActivity: "assessment_diagnosis", cognitiveTask: "diagnostic_investigation" } as const;
    const draft = {
      vignette: "A patient with a previously repaired abdominal aortic aneurysm reports bleeding and a new deep abdominal pain.",
      stem: "What is the most appropriate next step?",
      correctAnswer: "Obtain CT angiography",
      distractors: ["Start a proton pump inhibitor", "Administer an antifibrinolytic", "Refer for elective surgery", "Repeat upper endoscopy"]
    };
    expect(alignmentIssue(draft, tags)).toBeUndefined();
    expect(alignmentIssue({ ...draft, stem: "Which of the following is the best investigation?" }, tags)).toContain("diagnostic investigations");
  });

  it.each([
    {
      task: "physical_exam_interpretation", activity: "assessment_diagnosis",
      vignette: "A patient has a bounding pulse and a wide pulse pressure.",
      stem: "Which murmur would be expected on auscultation?",
      options: ["Early diastolic decrescendo murmur", "Opening snap with diastolic rumble", "Holosystolic apical murmur", "Midsystolic click", "Continuous infraclavicular murmur"]
    },
    {
      task: "follow_up_monitoring", activity: "management",
      vignette: "A patient has a mildly elevated first blood pressure reading after hurrying to the clinic and has no symptoms.",
      stem: "What is the most appropriate next step?",
      options: ["Repeat the measurement after rest", "Begin antihypertensive medication", "Arrange an echocardiogram", "Order a renal artery ultrasound", "Refer to the emergency department"]
    },
    {
      task: "difficult_news", activity: "communication",
      vignette: "After a patient's partner dies, the patient asks for time alone and says they would like a friend nearby.",
      stem: "What is the most appropriate next step?",
      options: ["Offer to contact the friend with permission", "Begin discussing bereavement resources", "Ask the patient to call back tomorrow", "Schedule a family meeting", "Explain the administrative process"]
    }
  ] as const)("recognizes the expanded decision for $task", ({ task, activity, vignette, stem, options }) => {
    const assignment = { ...request().blueprint, physicianActivity: activity, cognitiveTask: task };
    expect(alignmentIssue({ vignette, stem, correctAnswer: options[0], distractors: options.slice(1) }, assignment)).toBeUndefined();
  });

  it("validates against trusted assignments and rejects multiline vignettes and unavailable ECGs", () => {
    const question = generated();
    expect(() => validateQuestionQuality(question, [], { ...question.blueprint, cognitiveTask: "ecg_interpretation", physicianActivity: "assessment_diagnosis" })).toThrow(/stem|treatment/);
    question.vignette += "\nVital signs: BP 120/80.";
    expect(() => validateQuestionQuality(question, [])).toThrow(/paragraph/);
    question.vignette = "An adult has palpitations. The tracing is shown in the unavailable image.";
    question.stem = "Which rhythm is demonstrated?";
    question.blueprint = { ...question.blueprint, physicianActivity: "assessment_diagnosis", cognitiveTask: "ecg_interpretation" };
    expect(() => validateQuestionQuality(question, [])).toThrow(/ECG description/);
  });

  it("rejects an explanation admitting that an answer was forced to fit the task", () => {
    const question = generated();
    question.options.find(({ id }) => id === question.correctOptionId)!.explanation = "Antibiotics are the main treatment. However, options must reflect procedural interventions, so choose a procedure.";
    expect(() => validateQuestionQuality(question, [])).toThrow(/forces the answer/);
  });

  it("rejects mock-chart artifacts rather than displaying them as patient facts", () => {
    const question = generated();
    question.vignette += " A test was performed in a previous mock chart.";
    expect(() => validateQuestionQuality(question, [])).toThrow(/mock-chart/);
  });

  it("recognizes the task-specific style examples across all 31 tasks", () => {
    for (const task of Object.keys(exemplars.tasks) as (keyof typeof exemplars.tasks)[]) {
      for (const example of exemplars.tasks[task]) {
        const entry = eligibility.find((e) => e.cognitiveTasks.includes(task))!;
        expect(alignmentIssue({ vignette: example.vignette, stem: example.stem, correctAnswer: example.options[0], distractors: example.options.slice(1) }, {
          discipline: entry.discipline, physicianActivity: entry.physicianActivity, careDimension: entry.careDimension,
          cognitiveTask: task, mccObjectiveIds: [entry.objectiveId]
        }), task).toBeUndefined();
      }
    }
  });

  it("rejects an ineligible combination before any provider call", async () => {
    const input = request();
    input.blueprint = { ...input.blueprint, mccObjectiveIds: ["82"] };
    input.topicId = "mcc.82";
    expect(assignmentIsEligible(input)).toBe(false);
    await expect(generateQuestion(input, "test-key")).rejects.toThrow(/eligible/);
    expect(generateContent).not.toHaveBeenCalled();
  });

  it("repairs the actual structurally invalid draft and preserves the assignment", async () => {
    const input = { ...request(), model: "gemini-4-hydrogen" as const };
    const response = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([{ ...response, options: response.options.slice(0, 4) }, response]);
    const result = await generateQuestion(input, "test-key");
    expect(result.blueprint).toEqual(input.blueprint);
    expect(generateContent).toHaveBeenCalledTimes(4);
    expect(generateContent.mock.calls.map(([arg]) => arg.model)).toEqual(["gemini-4-hydrogen", "gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
    expect(generateContent.mock.calls.map(([arg]) => arg.config.thinkingConfig.thinkingLevel)).toEqual(["LOW", "LOW", "LOW", "LOW"]);
    const second = JSON.parse(generateContent.mock.calls[1][0].contents);
    expect(second.correctionRequired.structuralErrors).toMatch(/distractors/);
    expect(second.previousDraft).not.toHaveProperty("blueprint");
    expect(second.answerInstruction).toContain("weave exactly one brief, plausible detail into the vignette");
  });

  it("uses three calls for valid output and at most two candidates for structural errors", async () => {
    const input = request();
    const response = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([response]);
    await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    generateContent.mockClear();
    reviewProvider([{ ...response, options: response.options.slice(0, 4) }]);
    await expect(generateQuestion(input, "test-key")).rejects.toMatchObject({ code: "INVALID_GENERATED_QUESTION", diagnostic: { stage: "candidate", category: "schema" } });
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it("keeps the blind reviewer free of keys and teaching, and grounds only that reviewer", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const grounding = { webSearchQueries: ["optional clinical reference"], groundingChunks: [{ web: { uri: "https://example.org/reference" } }] };
    reviewProvider([candidate], { grounding });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const events: { stage: string; data: unknown }[] = [];
    const result = await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    const clinicalCall = generateContent.mock.calls.find(([arg]) => JSON.parse(arg.contents).question?.options?.[0]?.hint === undefined && JSON.parse(arg.contents).question)!;
    const clinical = JSON.parse(clinicalCall[0].contents);
    expect(Object.keys(clinical.question).sort()).toEqual(["options", "stem", "vignette"]);
    expect(clinical.question.options.every((o: unknown) => typeof o === "string")).toBe(true);
    expect(clinicalCall[0].config.tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }]);
    expect(clinicalCall[0].config.systemInstruction).toContain("If the detail makes another answer equally defensible, report an ambiguity correction");
    expect(generateContent.mock.calls[0][0].config.tools).toBeUndefined();
    expect(generateContent.mock.calls[2][0].config.tools).toBeUndefined();
    expect(events).toHaveLength(8);
    expect(events).toContainEqual(expect.objectContaining({ stage: "clinical", data: expect.objectContaining({ grounding }) }));
    expect(clinical.question.options).toEqual([...candidate.options.slice(1).map(({ text }) => text), candidate.options[0].text]);
    const feedback = JSON.parse(generateContent.mock.calls[2][0].contents).reviewFeedback.clinical;
    expect(feedback).toMatchObject({ answerText: candidate.options[0].text, strongestAlternativeText: candidate.options[1].text });
    expect(events).toContainEqual(expect.objectContaining({ stage: "clinical", data: expect.objectContaining({ review: expect.objectContaining({ answerText: candidate.options[0].text }) }) }));
    expect(result).not.toHaveProperty("reviews");
    expect(generateContent.mock.calls[0][0].config).not.toHaveProperty("temperature");
  });

  it("keeps all model answer payloads, schemas and intermediate traces free of option IDs and indexes", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate]);
    const events: { stage: string; data: unknown }[] = [];
    const result = await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    function assertNoAnswerIds(value: unknown): void {
      if (value === null || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        expect(["id", "correctOptionId", "correctIndex", "answerId", "strongestDistractorId", "blindAnswerId", "index"]).not.toContain(key);
        assertNoAnswerIds(child);
      }
    }
    for (const [arg] of generateContent.mock.calls) {
      const prompt = JSON.parse(arg.contents);
      for (const key of ["question", "draft", "reviewFeedback", "lengthBudget", "previousDraft"]) assertNoAnswerIds(prompt[key]);
      assertNoAnswerIds(arg.config.responseJsonSchema);
    }
    for (const event of events.filter(({ stage }) => ["candidate", "clinical", "refinement"].includes(stage))) assertNoAnswerIds(event.data);
    expect(result.options.map(({ id }) => id)).toEqual(["A", "B", "C", "D", "E"]);
    expect(clinicalQuestionSchema.safeParse(result).success).toBe(true);
  });

  it.each(["answerText", "strongestAlternativeText"] as const)("continues refinement when clinical %s is invalid", async (field) => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { clinical: { [field]: "A choice not supplied in the case" } });
    await generateQuestion(input, "test-key");
    const feedback = JSON.parse(generateContent.mock.calls[2][0].contents).reviewFeedback;
    expect(feedback.clinical).toBeNull();
    expect(feedback.reviewFailures).toEqual(["clinical.INVALID_REVIEW"]);
    expect(feedback.corrections).toEqual([]);
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("always refines using the actual draft and clinical findings without re-reviewing", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { clinical: { corrections: [giveaway] } });
    const result = await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    const revision = JSON.parse(generateContent.mock.calls[2][0].contents);
    expect(revision.draft).toEqual(readQuestionDraft(draftContent(candidate)));
    expect(revision.draft).not.toHaveProperty("blueprint");
    expect(revision.avoidScenarios).toEqual(input.avoidSignatures);
    expect(revision.lengthBudget).toMatchObject({ correctWords: 3, maximumKeyWords: 5, exceedsLimit: false });
    expect(revision.reviewFeedback.clinical).not.toHaveProperty("corrections");
    expect(revision.reviewFeedback.corrections).toEqual([expect.objectContaining({ reviewer: "clinical", kind: "answer_giveaway" })]);
    expect(revision.reviewFeedback.clinical.answerText).toBe(draftContent(candidate).correctAnswer);
    expect(result.blueprint).toEqual(input.blueprint);
  });

  it("passes a clinical calculation to refinement so a numerical key can be corrected", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const answer = candidate.options.find((option) => option.id === candidate.correctOptionId)!;
    const alternative = candidate.options.find((option) => option.id !== candidate.correctOptionId)!;
    const calculation = { formula: "PPV = TP / (TP + FP)", substitution: "160 / (160 + 40)", result: "80%" };
    const corrected = { ...candidate, correctOptionId: alternative.id };
    reviewProvider([candidate], {
      clinical: { independentAnswerText: alternative.text, answerText: alternative.text, strongestAlternativeText: answer.text, calculation, corrections: [correctness] },
      refined: corrected
    });

    const result = await generateQuestion(input, "test-key");
    const refinement = generateContent.mock.calls[2][0];
    const feedback = JSON.parse(refinement.contents).reviewFeedback;
    expect(feedback.clinical.calculation).toEqual(calculation);
    expect(feedback.clinical.answerText).toBe(alternative.text);
    expect(refinement.config.tools).toBeUndefined();
    expect(refinement.config.systemInstruction).toContain("correct the key and all related teaching");
    expect(result.options.find((option) => option.id === result.correctOptionId)?.text).toBe(alternative.text);
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("passes a none-defensible verdict and independent answer so refinement can rebuild all choices", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const independentAnswerText = "Primary PCI";
    const clinicalError = { kind: "clinical_error" as const,
      evidence: "None of the supplied options provides the indicated definitive treatment.",
      correction: `Replace the key with ${independentAnswerText} and make the other choices plausible near-misses.` };
    const corrected = { ...candidate, correctOptionId: candidate.options[0].id,
      options: candidate.options.map((option, index) => index === 0 ? { ...option, text: independentAnswerText } : option) };
    reviewProvider([candidate], {
      clinical: { independentAnswerText, choiceStatus: "none_defensible", answerText: null, corrections: [clinicalError] },
      refined: corrected
    });

    const result = await generateQuestion(input, "test-key");
    const revision = JSON.parse(generateContent.mock.calls[2][0].contents);
    expect(revision.reviewFeedback.clinical).toMatchObject({ independentAnswerText, choiceStatus: "none_defensible", answerText: null });
    expect(revision.reviewFeedback.corrections).toContainEqual({ ...clinicalError, reviewer: "clinical" });
    expect(revision.reviewFeedback.clinical.choiceStatus).not.toBe("matched");
    expect(result.options).toHaveLength(5);
    expect(result.options.some((option) => /none of these/i.test(option.text))).toBe(false);
    expect(result.options.find((option) => option.id === result.correctOptionId)?.text).toBe(independentAnswerText);
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("delivers despite answer disagreement, uncertainty, and absent grounding", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { disagree: true, clinical: { advisories: ["A plausible alternative is worth discussing; no proven defect."] } });
    await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    generateContent.mockClear();
    reviewProvider([candidate], { clinical: { independentAnswerText: null, choiceStatus: "uncertain", answerText: null, strongestAlternativeText: null, advisories: ["Uncertain about one distinction; sources were unavailable."] }, grounding: { groundingChunks: [] } });
    await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    const clinicalCall = generateContent.mock.calls[1][0];
    expect(clinicalCall.config.responseJsonSchema.properties).not.toHaveProperty("references");
    expect(clinicalCall.config.responseJsonSchema.properties).not.toHaveProperty("verificationCategory");
    expect(JSON.parse(clinicalCall.contents)).not.toHaveProperty("forceVerification");
  });

  it("delivers a schema-valid assignment mismatch without spending a candidate repair call", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which diagnosis is most likely?" };
    const events: { stage: string; data: unknown }[] = [];
    const warnings: unknown[] = [];
    reviewProvider([candidate]);
    await generateQuestion(input, "test-key", {
      onTrace: (event) => events.push(event),
      onQualityWarning: (warning) => warnings.push(warning)
    });
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(events).toContainEqual(expect.objectContaining({ stage: "validation", data: expect.objectContaining({ code: "BLUEPRINT_MISMATCH" }) }));
    expect(warnings).toContainEqual(expect.objectContaining({
      category: "quality", code: "BLUEPRINT_MISMATCH",
      issues: [expect.objectContaining({ code: "BLUEPRINT_MISMATCH", message: expect.stringContaining("initial_stabilization") })]
    }));
  });

  it.each(["malformed", "unavailable"] as const)("delivers a valid draft when a reviewer is %s", async (failure) => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }], { clinical: failure });
    const trace: { stage: string; data: unknown }[] = [];
    await generateQuestion(input, "test-key", { onTrace: (event) => trace.push(event) });
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(trace.at(-1)?.data).toMatchObject({ accepted: true, reviewIncomplete: true, outcome: "refined_unchanged" });
  });

  it("routes clinical correctness findings to one revision", async () => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }], {
      clinical: { corrections: [correctness] }
    });
    await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(JSON.parse(generateContent.mock.calls[2][0].contents).reviewFeedback.corrections[0].kind).toBe("clinical_error");
  });

  it("does not deliver a structurally invalid refinement", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const invalid = { ...candidate, options: candidate.options.slice(0, 4) };
    reviewProvider([candidate, invalid], { clinical: { corrections: [correctness] } });
    await expect(generateQuestion(input, "test-key")).rejects.toMatchObject({ code: "INVALID_REFINEMENT", diagnostic: { category: "schema" } });
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("preserves a final provider quota error without delivering the bare draft", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { clinical: { corrections: [giveaway] }, revisionError: new Error("429 quota exhausted") });
    const events: { data: unknown }[] = [];
    await expect(generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) })).rejects.toMatchObject({ code: "QUOTA_EXHAUSTED" });
    expect(events.at(-1)?.data).toMatchObject({ accepted: false, outcome: "rejected_refinement", refinementFailure: "QUOTA_EXHAUSTED" });
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("rejects a structurally invalid final question without a fallback and preserves its diagnostic", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { refined: { ...candidate, options: candidate.options.slice(0, 4) }, clinical: { corrections: [giveaway] } });
    await expect(generateQuestion(input, "test-key")).rejects.toMatchObject({ code: "INVALID_REFINEMENT", diagnostic: { issues: [expect.objectContaining({ path: ["distractors"], code: "too_small" })] } });
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("normalizes explicit correct-answer teaching without retries or changes to structured output and thinking", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const raw = finalContent(candidate);
    reviewProvider([candidate], { rawRefined: raw });
    const result = await generateQuestion(input, "test-key");
    const correct = result.options.find((option) => option.id === result.correctOptionId)!;
    expect(result).not.toHaveProperty("shortExplanation");
    expect(correct.explanation).toBe(finalContent(candidate).correctAnswer.explanation);
    expect(correct.hint).toBe("Consider how the case findings support this choice.");
    expect(clinicalQuestionSchema.safeParse(result).success).toBe(true);
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(generateContent.mock.calls.map(([arg]) => arg.config.thinkingConfig.thinkingLevel)).toEqual(["LOW", "LOW", "LOW"]);
    for (const [arg] of generateContent.mock.calls) {
      expect(arg.config.responseMimeType).toBe("application/json");
      expect(arg.config.responseJsonSchema.type).toBe("object");
    }
  });

  it.each(["json", "schema", "quality"] as const)("logs safe %s validation diagnostics by default and retains them in traces", async (category) => {
    vi.stubEnv("QUESTION_GENERATION_LOG_LEVEL", "info");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const raw = finalContent(candidate);
    raw.vignette += " PRIVATE_MODEL_CONTENT_test-key";
    if (category === "schema") raw.distractors[0].hint = "";
    if (category === "quality") raw.correctAnswer.text = "Arrange an immediate comprehensive assessment for reperfusion with the appropriate cardiology service";
    reviewProvider([candidate], { rawRefined: raw, malformedRefinement: category === "json" });
    const events: { stage: string; data: unknown }[] = [];
    let delivered: ClinicalQuestion | undefined;
    if (category === "quality") delivered = await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    else await expect(generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) })).rejects.toMatchObject({ code: category === "json" ? "INVALID_JSON" : "INVALID_REFINEMENT", diagnostic: { category } });
    const rows = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[question-generation:validation] "));
    expect(rows).toHaveLength(1);
    const diagnostic = JSON.parse(rows[0].slice("[question-generation:validation] ".length));
    expect(diagnostic).toMatchObject({ requestId: expect.any(String), stage: "refinement", category,
      code: category === "json" ? "INVALID_JSON" : category === "schema" ? "INVALID_REFINEMENT" : "ANSWER_LENGTH_GIVEAWAY" });
    if (category === "schema") expect(diagnostic.issues).toContainEqual(expect.objectContaining({ path: ["distractors", 0, "hint"], message: expect.stringContaining(">=15 characters") }));
    expect(events).toContainEqual(expect.objectContaining({ stage: "validation", data: diagnostic }));
    if (category === "quality") expect(delivered).toBeDefined();
    expect(rows[0]).not.toContain("PRIVATE");
    expect(rows[0]).not.toContain("test-key");
    expect(debug).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("bounds schema diagnostics and suppresses unknown field names that contain model content or credentials", async () => {
    vi.stubEnv("QUESTION_GENERATION_LOG_LEVEL", "info");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const raw = { ...finalContent(candidate), vignette: "", stem: "", correctAnswer: { text: "", explanation: "" }, highYieldPearl: "", vignetteSignature: "",
      PRIVATE_MODEL_CONTENT_test_key: "PRIVATE_MODEL_CONTENT_test-key" };
    raw.distractors = raw.distractors.map((option) => ({ ...option, text: "", hint: "", explanation: "" }));
    reviewProvider([candidate], { rawRefined: raw });
    await expect(generateQuestion(input, "test-key")).rejects.toMatchObject({ code: "INVALID_REFINEMENT", diagnostic: { category: "schema" } });
    const line = String(warn.mock.calls.find(([value]) => String(value).startsWith("[question-generation:validation] "))![0]);
    const diagnostic = JSON.parse(line.slice("[question-generation:validation] ".length));
    expect(diagnostic.issues).toHaveLength(10);
    expect(diagnostic.issueCount).toBeGreaterThan(10);
    expect(diagnostic.truncated).toBe(true);
    for (const issue of diagnostic.issues) {
      expect(issue.message.length).toBeLessThanOrEqual(240);
      expect(issue.path.length).toBeLessThanOrEqual(8);
    }
    expect(line).not.toContain("PRIVATE_MODEL_CONTENT");
    expect(line).not.toContain("test-key");
  });

  it("reports unknown fields without echoing their names in warnings or traces", async () => {
    vi.stubEnv("QUESTION_GENERATION_LOG_LEVEL", "info");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { rawRefined: { ...finalContent(candidate), "PRIVATE_MODEL_CONTENT_test-key": "not for logging" } });
    const events: { stage: string; data: unknown }[] = [];
    await expect(generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) })).rejects.toMatchObject({ code: "INVALID_REFINEMENT", diagnostic: { category: "schema" } });
    const line = String(warn.mock.calls.find(([value]) => String(value).startsWith("[question-generation:validation] "))![0]);
    const diagnostic = JSON.parse(line.slice("[question-generation:validation] ".length));
    expect(diagnostic.issues).toContainEqual({ path: [], code: "unrecognized_keys", message: "Unexpected fields in structured response." });
    const validation = events.filter((event) => event.stage === "validation");
    expect(validation).toHaveLength(1);
    for (const value of [line, JSON.stringify(validation[0].data)]) {
      expect(value).not.toContain("PRIVATE");
      expect(value).not.toContain("test-key");
    }
  });

  it("preserves final refinement after one initial repair, for at most four calls", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const invalid = { ...candidate, options: candidate.options.slice(0, 4) };
    reviewProvider([invalid, candidate], { clinical: { corrections: [correctness] } });
    await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(4);
    expect(JSON.parse(generateContent.mock.calls[3][0].contents).draft).toEqual(readQuestionDraft(draftContent(candidate)));
    generateContent.mockClear();
    reviewProvider([invalid, candidate, invalid], { clinical: { corrections: [correctness] } });
    await expect(generateQuestion(input, "test-key")).rejects.toMatchObject({ code: "INVALID_REFINEMENT", diagnostic: { stage: "refinement", category: "schema" } });
    expect(generateContent).toHaveBeenCalledTimes(4);
  });

  it("delivers when clinical review fails without manufacturing a quality rejection", async () => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }], { clinical: "malformed" });
    await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("times out review locally and delivers the valid draft within the request deadline", async () => {
    vi.useFakeTimers();
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }]);
    const provider = generateContent.getMockImplementation()!;
    generateContent.mockImplementation((arg) => JSON.parse(arg.contents).question ? new Promise(() => {}) : provider(arg));
    const reviewTimeout = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(reviewTimeout.signal);
    const pending = generateQuestion(input, "test-key");
    await vi.advanceTimersByTimeAsync(0);
    expect(REVIEW_DEADLINE_MS).toBeLessThan(GENERATION_DEADLINE_MS);
    expect(timeout).toHaveBeenCalledWith(REVIEW_DEADLINE_MS);
    reviewTimeout.abort();
    await pending;
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("routes the supplied wording-regression finding and advisory into a consistent final distractor edit", async () => {
    // This fixture labels construction only; it does not certify its legal or clinical content.
    expect(distractorRegression.provenance.clinicalReviewStatus).toBe("not_reviewed");
    expect(distractorRegression.provenance.legalReviewStatus).toBe("not_reviewed");
    const candidate = generatedQuestionSchema.parse(distractorRegression.question);
    const entry = eligibility.find((e) => e.objectiveId === candidate.blueprint.mccObjectiveIds[0] &&
      e.discipline === candidate.blueprint.discipline && e.physicianActivity === candidate.blueprint.physicianActivity &&
      e.careDimension === candidate.blueprint.careDimension && e.cognitiveTasks.includes(candidate.blueprint.cognitiveTask))!;
    const input = { ...request(), topicId: `mcc.${entry.objectiveId}`, blueprint: candidate.blueprint, enablingObjectiveId: entry.enablingObjectiveId };
    const correction = { kind: "answer_giveaway" as const,
      evidence: "Four obviously inappropriate responses contrast with the sole supportive legal-resource response.",
      correction: "Replace the employment-before-shelter filler with a respectful competing support response and keep one best answer." };
    const advisory = "For the employment-before-shelter option, use a respectful housing/income-support response so the vignette is needed to distinguish it from legal-resource support.";
    const replacement = {
      id: "D" as const,
      text: "Acknowledge her financial concerns and offer a social work consultation focused on emergency housing and income support.",
      hint: "Distinguish immediate housing and income support from advice about immigration status.",
      explanation: "Housing and income support may address economic barriers, but this response does not directly address the patient's specific fear about immigration status."
    };
    const refined = { ...candidate, options: candidate.options.map((o) => o.id === "D" ? replacement : o.id === candidate.correctOptionId ? { ...o, explanation: "Specialized legal support directly addresses the patient’s stated immigration concern; housing and income support alone address different practical barriers.", text: "Acknowledge her concerns and offer confidential specialist legal advice about immigration status and safe access to support." } : o) };
    reviewProvider([candidate], { clinical: { corrections: [correction], advisories: [advisory] }, refined });
    const result = await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    const editor = JSON.parse(generateContent.mock.calls[2][0].contents);
    expect(editor.reviewFeedback.corrections).toContainEqual({ ...correction, reviewer: "clinical" });
    expect(editor.reviewFeedback.advisories).toContain(advisory);
    expect(result.options.find((o) => o.text === replacement.text)).toMatchObject({ text: replacement.text, hint: replacement.hint, explanation: replacement.explanation });
    expect(result.correctOptionId).toBe(result.options.find((o) => o.text === refined.options.find((o) => o.id === refined.correctOptionId)!.text)!.id);
    expect(clinicalQuestionSchema.safeParse(result).success).toBe(true);
  });

  it("passes every advisory to the final editor even without correction requests", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { clinical: { advisories: ["The explanation assumes a condition is stable although the case never says so.", "Consider replacing the ambiguous competing option."] } });
    await generateQuestion(input, "test-key");
    const editor = JSON.parse(generateContent.mock.calls[2][0].contents);
    expect(editor.reviewFeedback.advisories).toHaveLength(2);
    expect(editor.reviewFeedback.corrections).toEqual([]);
    expect(editor.reviewFeedback.clinical.answerText).toBe(draftContent(candidate).correctAnswer);
    expect(editor.context.assignment).toEqual(input.blueprint);
    expect(editor.context.objective.enablingObjective.id).toBe(input.enablingObjectiveId);
  });

  it("always writes full final teaching with no findings and no model summary", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { clinical: { advisories: [] } });
    const events: { data: unknown }[] = [];
    const result = await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(events.at(-1)?.data).toMatchObject({ outcome: "refined_unchanged", changed: false, changedFields: [] });
    expect(clinicalQuestionSchema.safeParse(result).success).toBe(true);
    expect(result).not.toHaveProperty("summary");
    expect(result).not.toHaveProperty("question");
    const finalCall = generateContent.mock.calls[2][0];
    expect(JSON.parse(finalCall.contents).reviewFeedback.advisories).toEqual([]);
    expect(finalCall.config.systemInstruction).toContain("Independently audit the actual draft");
    expect(finalCall.config.systemInstruction).toContain("reviewer agreement is not proof of quality");
    expect(finalCall.config.systemInstruction).toContain("omitting the clue still leaves the same single best answer");
  });

  it("does not count newly generated teaching as a change to the core question", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const refined = { ...candidate, options: candidate.options.map((option) => option.id === candidate.correctOptionId ? { ...option, explanation: option.explanation + " Prioritize the time-sensitive finding." } : option) };
    reviewProvider([candidate], { refined });
    const events: { data: unknown }[] = [];
    const result = await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    expect(finalContent(result).correctAnswer.explanation).toBe(finalContent(refined).correctAnswer.explanation);
    expect(events.at(-1)?.data).toMatchObject({ outcome: "refined_unchanged", changed: false, changedFields: [] });
  });

  it("maps a rewritten final answer and reordered options independently of the draft IDs", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const refined: GeneratedQuestion = { ...candidate, correctOptionId: "B", options: [candidate.options[4],
      { ...candidate.options[1], text: "Urgent coronary angiography", explanation: "The final case requires urgent coronary angiography based on its time-sensitive findings." }, candidate.options[0], candidate.options[3], candidate.options[2]] };
    reviewProvider([candidate], { refined });
    const events: { data: unknown }[] = [];
    const result = await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    const answer = result.options.find((option) => option.id === result.correctOptionId)!;
    expect(answer.text).toBe("Urgent coronary angiography");
    expect(answer.explanation).toBe(finalContent(refined).correctAnswer.explanation);
    expect(answer.hint).toBe("Consider how the case findings support this choice.");
    for (const original of refined.options.filter(({ id }) => id !== refined.correctOptionId)) {
      expect(result.options.find(({ text }) => text === original.text)).toMatchObject({ text: original.text, hint: original.hint, explanation: original.explanation });
    }
    expect(events.at(-1)?.data).toMatchObject({ outcome: "refined_changed", changedFields: ["correctAnswer", "distractors"] });
    expect(JSON.parse(generateContent.mock.calls[2][0].contents).reviewFeedback.clinical.answerText).toBe(draftContent(candidate).correctAnswer);
  });

  it("delivers duplicate scenarios and answer-leaking hints while retaining diagnostics", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const events: { stage: string; data: unknown }[] = [];
    reviewProvider([candidate]);
    await generateQuestion({ ...input, avoidSignatures: [candidate.vignetteSignature] }, "test-key", { onTrace: (event) => events.push(event) });
    expect(events).toContainEqual(expect.objectContaining({ stage: "validation", data: expect.objectContaining({ code: "DUPLICATE_SCENARIO" }) }));
    expect(generateContent).toHaveBeenCalledTimes(3);
    generateContent.mockClear();
    const refined = { ...candidate, options: candidate.options.map((option, index) => index === 1 ? {
      ...option, hint: `Select ${candidate.options[0].text} instead.`
    } : option) };
    reviewProvider([candidate], { refined });
    const leaked = await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    expect(leaked).toBeDefined();
    expect(events).toContainEqual(expect.objectContaining({ stage: "validation", data: expect.objectContaining({ code: "ANSWER_LEAK" }) }));
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("routes the measured length defect to refinement despite empty or unavailable reviews (unavailable=%s)", async (unavailable) => {
    const candidate = generatedQuestionSchema.parse(lengthRegression.question);
    const entry = eligibility.find((e) => e.objectiveId === "21-1" && e.discipline === "psychiatry" && e.physicianActivity === "professional_behaviours" && e.careDimension === "psychosocial" && e.cognitiveTasks.includes("capacity_consent"))!;
    const input = { ...request(), topicId: "mcc.21-1", blueprint: candidate.blueprint, enablingObjectiveId: entry.enablingObjectiveId };
    const refined = { ...candidate, options: candidate.options.map((option) => option.id === candidate.correctOptionId ? {
      ...option, text: "Assess capacity for this surgical decision and involve the legally appropriate substitute decision-maker if he lacks capacity."
    } : option) };
    reviewProvider([candidate], { refined, clinical: unavailable ? "unavailable" : { advisories: [] } });
    const result = await generateQuestion(input, "test-key");
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(JSON.parse(generateContent.mock.calls[2][0].contents).reviewFeedback.corrections).toContainEqual(expect.objectContaining({ reviewer: "construction", kind: "answer_giveaway", evidence: expect.stringContaining("23 words") }));
    expect(optionLengthIssue(draftContent(result))).toBeUndefined();
  });

  it.each([false, true])("delivers a structurally valid length giveaway only when refinement succeeds (failure=%s)", async (failure) => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    candidate.options[0].text = "Arrange an immediate comprehensive assessment for reperfusion with the appropriate cardiology service";
    reviewProvider([candidate], { clinical: "unavailable", ...(failure ? { revisionError: new Error("provider unavailable") } : {}) });
    if (failure) await expect(generateQuestion(input, "test-key")).rejects.toMatchObject({ code: "GENERATION_FAILED" });
    else expect(await generateQuestion(input, "test-key")).toBeDefined();
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("delivers a final length giveaway and records its quality diagnostic", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    const refined = { ...candidate, options: candidate.options.map((option, index) => index === 0 ? { ...option, text: "Arrange an immediate comprehensive assessment for reperfusion with the appropriate cardiology service" } : option) };
    reviewProvider([candidate], { refined });
    const events: { stage: string; data: unknown }[] = [];
    await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    expect(events).toContainEqual(expect.objectContaining({ stage: "validation", data: expect.objectContaining({ code: "ANSWER_LENGTH_GIVEAWAY" }) }));
  });

  it("does not count an internal signature-only edit as changed question content", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { refined: { ...candidate, vignetteSignature: "different-internal-signature" } });
    const events: { data: unknown }[] = [];
    await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    expect(events.at(-1)?.data).toMatchObject({ outcome: "refined_unchanged", changed: false, changedFields: [] });
  });

  it("passes reviewer failure diagnostics to the final editor", async () => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }], { clinical: "malformed" });
    await generateQuestion(input, "test-key");
    const finalCall = generateContent.mock.calls[2][0];
    const editor = JSON.parse(finalCall.contents);
    expect(editor.reviewFeedback.reviewFailures).toEqual(["clinical.INVALID_REVIEW"]);
    expect(editor.reviewFeedback.clinical).toBeNull();
    expect(finalCall.config.systemInstruction).toContain("Keep a clue that still fits the revised case, add one if missing");
  });

  it.each([false, true])("does not recursively repair a malformed final question (known defect=%s)", async (knownDefect) => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }], {
      malformedRefinement: true, clinical: { corrections: knownDefect ? [correctness] : [] }
    });
    await expect(generateQuestion(input, "test-key")).rejects.toMatchObject({ code: "INVALID_JSON", diagnostic: { category: "json" } });
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("honors cancellation during final refinement without returning a fallback", async () => {
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }]);
    const provider = generateContent.getMockImplementation()!;
    const controller = new AbortController();
    generateContent.mockImplementation((arg) => {
      if (JSON.parse(arg.contents).draft) { controller.abort(); return new Promise(() => {}); }
      return provider(arg);
    });
    await expect(generateQuestion(input, "test-key", { signal: controller.signal })).rejects.toMatchObject({ code: "GENERATION_TIMEOUT" });
    expect(generateContent).toHaveBeenCalledTimes(3);
  });

  it("preserves quota errors and stops before calling providers on cancellation", async () => {
    generateContent.mockRejectedValue(new Error("429 quota exhausted"));
    await expect(generateQuestion(request(), "test-key")).rejects.toMatchObject({ code: "QUOTA_EXHAUSTED" });
    generateContent.mockClear();
    const controller = new AbortController(); controller.abort();
    await expect(generateQuestion(request(), "test-key", { signal: controller.signal })).rejects.toMatchObject({ code: "GENERATION_TIMEOUT" });
    expect(generateContent).not.toHaveBeenCalled();
  });

  it("enforces the deadline even if a provider ignores cancellation", async () => {
    vi.useFakeTimers();
    generateContent.mockImplementation(() => new Promise(() => {}));
    const pending = expect(generateQuestion(request(), "test-key")).rejects.toMatchObject({ code: "GENERATION_TIMEOUT", status: 504 });
    await vi.advanceTimersByTimeAsync(GENERATION_DEADLINE_MS);
    await pending;
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("keeps model output out of normal server logs", async () => {
    vi.stubEnv("QUESTION_GENERATION_LOG_LEVEL", "info");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }]);
    await generateQuestion(input, "test-key");
    expect(debug).not.toHaveBeenCalled();
  });

  it("logs filterable verbose results with stable call numbers and redacted metadata", async () => {
    vi.stubEnv("QUESTION_GENERATION_LOG_LEVEL", "verbose");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const input = { ...request(), model: "gemini-4-hydrogen" as const };
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate], { grounding: { webSearchQueries: ["reference test-key"] } });
    const events: { stage: string; data: unknown }[] = [];
    await generateQuestion(input, "test-key", { onTrace: (event) => events.push(event) });
    expect(debug).toHaveBeenCalledTimes(4);
    const allRows = debug.mock.calls.map(([line]) => {
      expect(line).toMatch(/^\[question-generation:verbose\] /);
      expect(line).not.toContain("test-key");
      return JSON.parse(String(line).slice("[question-generation:verbose] ".length));
    });
    const rows = allRows.filter((row) => row.event === "call_result");
    expect(rows.map((row) => row.model)).toEqual(["gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
    expect(rows.map((row) => row.thinkingLevel)).toEqual(["LOW", "LOW", "LOW"]);
    const calls = events.filter((event) => event.stage === "call");
    for (const [index, stage] of ["candidate", "clinical", "refinement"].entries()) {
      expect(calls).toContainEqual(expect.objectContaining({ data: expect.objectContaining({
        stage, thinkingLevel: "LOW", durationMs: expect.any(Number)
      }) }));
    }
    for (const event of calls) {
      expect(event.data).toHaveProperty("usage");
      expect(event.data).toHaveProperty("request");
      expect(event.data).toHaveProperty("nonTextParts", []);
    }
    expect(allRows.find((row) => row.event === "refinement_result")).toMatchObject({ model: "gemini-3.5-flash-lite", outcome: "refined_unchanged", changed: false, changedFields: [] });
    expect(rows.map(({ stage, call, round, status }) => ({ stage, call, round, status }))).toEqual([
      { stage: "candidate", call: 1, round: 1, status: "success" },
      { stage: "clinical", call: 2, round: 1, status: "success" },
      { stage: "refinement", call: 3, round: 2, status: "success" }
    ]);
    expect(rows[0].result.vignette).toBe(candidate.vignette);
    expect(rows[1].grounding.webSearchQueries).toEqual(["reference [REDACTED]"]);
    expect(new Set(rows.map((row) => row.requestId)).size).toBe(1);
    expect(rows.every((row) => row.level === "verbose" && row.event === "call_result" && row.durationMs >= 0)).toBe(true);
  });

  it("traces complete provider inputs and non-text response parts without credentials", async () => {
    const input = request();
    const candidate = { ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" };
    reviewProvider([candidate]);
    const provider = generateContent.getMockImplementation()!;
    const executableCode = { language: "PYTHON", code: "print(80 / (80 + 45))" };
    const codeExecutionResult = { outcome: "OUTCOME_OK", output: "0.64" };
    generateContent.mockImplementation(async (arg) => {
      const response = await provider(arg);
      const [first, ...remaining] = response.candidates ?? [];
      const includeCodeExecutionTrace = arg.config.tools?.some((tool: { codeExecution?: unknown }) => tool.codeExecution);
      return {
        ...response,
        candidates: [{
          ...first,
          content: {
            ...first?.content,
            parts: [
              ...(first?.content?.parts ?? []),
              ...(includeCodeExecutionTrace ? [{ executableCode }, { codeExecutionResult }] : [])
            ]
          }
        }, ...remaining]
      };
    });

    const traces: GenerationTrace[] = [];
    await generateQuestion(input, "private-test-credential", { onTrace: (event) => traces.push(event) });
    const callTraces = traces.filter((event) => event.stage === "call");
    expect(callTraces).toHaveLength(3);

    for (const [index, event] of callTraces.entries()) {
      const data = event.data as {
        stage: string;
        call: number;
        request: { model: string; contents: string; config: Record<string, unknown> };
        nonTextParts: unknown[];
      };
      const [sentRequest] = generateContent.mock.calls[index];
      const { abortSignal: _abortSignal, ...serializableConfig } = sentRequest.config;
      expect(data).toMatchObject({ stage: ["candidate", "clinical", "refinement"][index], call: index + 1 });
      expect(data.request).toEqual({ model: sentRequest.model, contents: sentRequest.contents, config: serializableConfig });
      expect(data.request.config).not.toHaveProperty("abortSignal");
      expect(data.nonTextParts).toEqual(index === 1 ? [
        { candidateIndex: 0, partIndex: 0, part: { executableCode } },
        { candidateIndex: 0, partIndex: 1, part: { codeExecutionResult } }
      ] : []);
    }

    const clinicalCall = (callTraces[1].data as { request: { config: Record<string, unknown> } }).request;
    expect(clinicalCall.config.tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }]);
    expect((callTraces[0].data as { request: { config: Record<string, unknown> } }).request.config).not.toHaveProperty("tools");
    expect((callTraces[2].data as { request: { config: Record<string, unknown> } }).request.config).not.toHaveProperty("tools");
    expect(JSON.stringify(callTraces)).not.toContain("private-test-credential");
    expect(JSON.stringify(callTraces)).not.toContain("headers");
  });

  it("keeps the full request on a failed provider call", async () => {
    const traces: GenerationTrace[] = [];
    generateContent.mockRejectedValue(Object.assign(new Error("private provider detail"), { status: 503 }));

    await expect(generateQuestion(request(), "private-test-credential", { onTrace: (event) => traces.push(event) }))
      .rejects.toMatchObject({ code: "GENERATION_FAILED", status: 503, message: "Provider request failed (HTTP 503): private provider detail" });

    const call = traces.find((event) => event.stage === "call")!;
    expect(call.data).toMatchObject({
      stage: "candidate", call: 1, status: "error",
      request: {
        model: "gemini-3.5-flash-lite",
        contents: expect.any(String),
        config: {
          systemInstruction: expect.any(String),
          responseMimeType: "application/json",
          responseJsonSchema: expect.any(Object),
          thinkingConfig: { thinkingLevel: "LOW" },
          httpOptions: { timeout: expect.any(Number) }
        }
      },
      nonTextParts: []
    });
    expect(call.data).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(JSON.stringify(call)).not.toContain("private-test-credential");
    expect(JSON.stringify(call)).not.toContain("private provider detail");
  });

  it("logs malformed clinical JSON and continues to refinement", async () => {
    vi.stubEnv("QUESTION_GENERATION_LOG_LEVEL", "debug");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const input = request();
    reviewProvider([{ ...generated(), blueprint: input.blueprint, stem: "Which treatment is most appropriate?" }], { clinical: "unavailable" });
    const provider = generateContent.getMockImplementation()!;
    generateContent.mockImplementation((arg) => {
      const prompt = JSON.parse(arg.contents);
      return prompt.question ? Promise.resolve({ text: "{broken JSON" }) : provider(arg);
    });
    await generateQuestion(input, "test-key");
    const rows = debug.mock.calls.map(([line]) => JSON.parse(String(line).slice("[question-generation:verbose] ".length))).filter((row) => row.event === "call_result");
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.stage === "clinical").result).toBe("{broken JSON");
    expect(rows.find((row) => row.stage === "clinical")).toMatchObject({ status: "success", call: 2 });
  });

  it("logs failed calls with safe codes and HTTP status rather than raw provider exceptions", async () => {
    vi.stubEnv("QUESTION_GENERATION_LOG_LEVEL", "verbose");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    generateContent.mockRejectedValue(Object.assign(new Error("429 quota exhausted: ?key=secret-credential"), { status: 429 }));
    await expect(generateQuestion(request(), "secret-credential")).rejects.toMatchObject({
      code: "QUOTA_EXHAUSTED", status: 429,
      message: "Provider returned a quota or rate limit error (HTTP 429): 429 quota exhausted: ?key=[REDACTED]"
    });
    expect(debug).toHaveBeenCalledTimes(1);
    const line = String(debug.mock.calls[0][0]);
    expect(line).not.toContain("secret-credential");
    expect(JSON.parse(line.slice("[question-generation:verbose] ".length))).toMatchObject({
      stage: "candidate", call: 1, status: "error", error: { code: "QUOTA_EXHAUSTED", httpStatus: 429 }
    });
  });

  it("shuffles choices in code, relabels them, and remaps the correct answer", () => {
    const question = generated();
    const originalCorrect = question.options.find((option) => option.id === question.correctOptionId)!;
    const randomized = shuffleQuestionOptions(question, () => 0);

    expect(randomized.options.map((option) => option.id)).toEqual(["A", "B", "C", "D", "E"]);
    expect(randomized.options.map((option) => option.text)).toEqual([
      question.options[1].text,
      question.options[2].text,
      question.options[3].text,
      question.options[4].text,
      question.options[0].text
    ]);
    expect(randomized.correctOptionId).toBe("E");
    expect(randomized.options[4]).toMatchObject({
      text: originalCorrect.text,
      hint: originalCorrect.hint,
      explanation: originalCorrect.explanation
    });
  });

  it("does not mutate the model response while shuffling", () => {
    const question = generated();
    const original = structuredClone(question);
    shuffleQuestionOptions(question, () => 0.5);
    expect(question).toEqual(original);
  });
});
