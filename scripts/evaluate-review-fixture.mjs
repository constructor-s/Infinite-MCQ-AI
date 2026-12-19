// Opt-in wording regression replay: one blind clinical/distractor check, one refinement.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer, loadEnv } from "vite";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixturePath = process.argv[2] ?? fileURLToPath(new URL("../src/test/fixtures/obvious-communication-distractors.json", import.meta.url));
const output = process.argv[3] ?? "/tmp/iworld-review-fixture-evaluation.json";
const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
const report = { fixtureId: fixture.id, provenance: fixture.provenance, calls: 0, clinicalReviewStatus: "targeted_review_only", legalReviewStatus: "not_reviewed", purpose: "Known wording-regression replay, not a held-out quality or medical/legal validation study." };
const env = { ...loadEnv("development", root, ""), ...process.env };
const apiKey = env.GEMINI_API_KEY;
let server;
try {
  if (!apiKey) throw Object.assign(new Error("Missing API key"), { code: "MISSING_API_KEY" });
  server = await createServer({ root, configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, appType: "custom", logLevel: "error" });
  const review = await server.ssrLoadModule("/src/server/questionReview.ts");
  const contracts = await server.ssrLoadModule("/src/lib/contracts.ts");
  const curriculum = await server.ssrLoadModule("/src/data/curriculum.ts");
  const draftTools = await server.ssrLoadModule("/src/server/questionDraft.ts");
  const { shuffleValues } = await server.ssrLoadModule("/src/lib/shuffleQuestion.ts");
  const { validateQuestionQuality } = await server.ssrLoadModule("/src/server/questionGeneration.ts");
  const { clinicalTools, GEMINI_THINKING_LEVEL: thinkingLevel, geminiModel, withOptionalGoogleSearch } = await server.ssrLoadModule("/src/server/geminiConfig.ts");
  const model = geminiModel("support", env);
  report.model = model;
  const { PROMPT_VERSION } = await server.ssrLoadModule("/src/lib/blueprint.ts");
  report.promptVersion = PROMPT_VERSION;
  const question = contracts.generatedQuestionSchema.parse(fixture.question);
  const tags = question.blueprint;
  const entry = curriculum.eligibility.find((e) => e.objectiveId === tags.mccObjectiveIds[0] && e.discipline === tags.discipline &&
    e.physicianActivity === tags.physicianActivity && e.careDimension === tags.careDimension && e.cognitiveTasks.includes(tags.cognitiveTask));
  if (!entry) throw Object.assign(new Error("Fixture assignment is no longer eligible"), { code: "INELIGIBLE_FIXTURE" });
  const input = contracts.generateQuestionRequestSchema.parse({ topicId: curriculum.objectiveTopicId(entry.objectiveId), blueprint: tags, enablingObjectiveId: entry.enablingObjectiveId, avoidSignatures: [] });
  report.original = question;
  const draft = draftTools.readQuestionDraft({ vignette: question.vignette, stem: question.stem,
    correctAnswer: question.options.find(({ id }) => id === question.correctOptionId).text,
    distractors: question.options.filter(({ id }) => id !== question.correctOptionId).map(({ text }) => text) });
  report.draft = draftTools.questionCoreContent(draft);
  const { optionLengthIssue } = await server.ssrLoadModule("/src/server/questionOptions.ts");
  report.lengthIssueBefore = optionLengthIssue(draft) ?? null;
  report.callMetrics = [];
  const ai = new GoogleGenAI({ apiKey });
  let evidence;
  async function call(stage, contents, schema, instruction) {
    report.stage = stage;
    const signal = AbortSignal.timeout(90_000);
    async function send(useSearch) {
      report.calls += 1;
      console.log(`Review fixture ${fixture.id}: ${stage} call=${report.calls} model=${model} thinkingLevel=${thinkingLevel}`);
      const startedAt = Date.now();
      const response = await ai.models.generateContent({ model, contents, config: {
        systemInstruction: instruction(Boolean(input.customGoal), useSearch), responseMimeType: "application/json", responseJsonSchema: z.toJSONSchema(schema),
        thinkingConfig: { thinkingLevel }, ...(stage === "clinical" ? { tools: clinicalTools(useSearch) } : useSearch ? { tools: [{ googleSearch: {} }] } : {}),
        abortSignal: signal, httpOptions: { timeout: 90_000 }
      } });
      report.callMetrics.push({ stage, call: report.calls, thinkingLevel, durationMs: Date.now() - startedAt, usage: response.usageMetadata });
      return response;
    }
    const response = await withOptionalGoogleSearch(apiKey, model, send, signal, env);
    if (stage === "clinical") evidence = review.reviewEvidence(response.candidates?.[0]?.groundingMetadata);
    return schema.parse(JSON.parse(response.text ?? ""));
  }
  const blindQuestion = { vignette: draft.vignette, stem: draft.stem,
    options: shuffleValues([draft.correctAnswer, ...draft.distractors]) };
  report.clinical = review.readClinicalReview(await call("clinical", review.clinicalPrompt(input, blindQuestion), review.clinicalReviewSchema, review.clinicalInstruction), blindQuestion.options);
  report.distractorExpectedFindingDetected = report.clinical.corrections.some((finding) => finding.kind === fixture.expected.correctionKind);
  report.constructionLengthIssueDetected = Boolean(report.lengthIssueBefore);
  report.expectedFindingDetected = report.distractorExpectedFindingDetected;
  const findings = review.reviewFindings(draft, report.clinical);
  report.reviewFeedback = { corrections: findings.corrections, advisories: findings.advisories,
    clinical: { independentAnswerText: report.clinical.independentAnswerText, choiceStatus: report.clinical.choiceStatus,
      answerText: report.clinical.answerText, strongestAlternativeText: report.clinical.strongestAlternativeText,
      decisiveCaseFact: report.clinical.decisiveCaseFact, calculation: report.clinical.calculation }, reviewFailures: [], evidence };
  const final = await call("refinement", review.refinementPrompt(input, draft, report.reviewFeedback), review.refinementSchema, review.refinementInstruction);
  report.refinement = { question: review.readRefinedQuestion(final) };
  report.lengthIssueAfter = optionLengthIssue(draftTools.questionCoreContent(report.refinement.question)) ?? null;
  validateQuestionQuality(report.refinement.question, [], tags);
  report.changedFields = review.changedQuestionFields(draft, report.refinement.question);
  report.changed = report.changedFields.length > 0;
  report.expectedFindingDetected = report.expectedFindingDetected || findings.corrections.some((finding) => finding.kind === fixture.expected.correctionKind);
  report.status = "completed";
  console.log(JSON.stringify({ fixtureId: fixture.id, calls: report.calls, expectedFindingDetected: report.expectedFindingDetected, changed: report.changed, output }));
} catch (error) {
  // Never dump raw SDK exceptions or the configured credential.
  const quota = /429|quota|resource_exhausted/i.test(error instanceof Error ? error.message : "");
  report.status = "failed";
  report.error = { code: quota ? "QUOTA_EXHAUSTED" : typeof error?.code === "string" ? error.code : "REPLAY_FAILED" };
  console.error(`Review fixture replay stopped: ${report.error.code}`);
  process.exitCode = 1;
} finally {
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  await server?.close();
}
