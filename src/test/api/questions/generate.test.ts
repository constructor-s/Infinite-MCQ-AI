import { clinicalQuestionSchema, DEFAULT_GEMINI_DRAFT_MODEL } from "../../../lib/contracts.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetch as handler, generationErrorResponse, generationSuccessResponse } from "../../../../api/questions/generate.js";
import { GenerationError } from "../../../server/questionGeneration.js";
import type { QuestionGenerationDiagnostic, QuestionQualityWarning } from "../../../lib/contracts.js";
import { makeQuestion } from "../../fixtures.js";
import evaluation from "../../../../curriculum/evaluation.json";

const { generateContent } = vi.hoisted(() => ({ generateContent: vi.fn() }));
vi.mock("@google/genai", async (importOriginal) => ({
  ...await importOriginal<typeof import("@google/genai")>(),
  GoogleGenAI: class { models = { generateContent }; }
}));

const originalKey = process.env.GEMINI_API_KEY;

afterEach(() => {
  generateContent.mockReset();
  vi.unstubAllEnvs();
  if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalKey;
});

function post(body: unknown) {
  return handler(new Request("http://localhost/api/questions/generate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  }));
}

const sample = makeQuestion();
const draft = { vignette: sample.vignette, stem: sample.stem, correctAnswer: sample.options[0].text,
  distractors: sample.options.slice(1).map(({ text }) => text) };
const clinical = { independentAnswerText: null, choiceStatus: "uncertain", answerText: null, strongestAlternativeText: null,
  decisiveCaseFact: "", calculation: null, corrections: [], advisories: [] };
const refined = { ...draft, correctAnswer: { text: draft.correctAnswer, explanation: sample.options[0].explanation },
  distractors: sample.options.slice(1).map(({ text, hint, explanation }) => ({ text, hint, explanation })),
  highYieldPearl: sample.highYieldPearl, vignetteSignature: sample.vignetteSignature };

describe("POST /api/questions/generate", () => {
  it("returns QC warnings beside the successful question", async () => {
    const question = makeQuestion();
    const warning: QuestionQualityWarning = {
      requestId: "request-id", stage: "refinement", category: "quality", code: "BLUEPRINT_MISMATCH",
      issues: [{ path: [], code: "BLUEPRINT_MISMATCH", message: "The stem must directly test risk_stratification." }],
      issueCount: 1, truncated: false
    };
    const response = generationSuccessResponse(question, [warning]);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ ...question, qualityWarnings: [warning] });
  });

  it("returns the same sanitized validation diagnostic attached to a generation error", async () => {
    const diagnostic: QuestionGenerationDiagnostic & { requestId: string } = {
      requestId: "request-id", stage: "refinement", category: "schema", code: "INVALID_REFINEMENT",
      issues: [{ path: ["distractors", 0, "hint"], code: "too_small", message: "Too small: expected string to have >=15 characters" }],
      issueCount: 1, truncated: false
    };
    const response = generationErrorResponse(new GenerationError("INVALID_REFINEMENT", "Final question was incomplete", 502, diagnostic));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: {
      code: "INVALID_REFINEMENT", message: "Final question was incomplete", diagnostic
    } });
  });

  it("carries a provider quota explanation and upstream HTTP status to the client", async () => {
    const response = generationErrorResponse(new GenerationError(
      "QUOTA_EXHAUSTED", "Provider returned a quota or rate limit error (HTTP 429): daily quota exhausted", 429
    ));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({ error: {
      code: "QUOTA_EXHAUSTED", message: expect.stringContaining("daily quota exhausted")
    } });
  });

  it("retries a 429 and a 503 from their original continuation without spending a second draft", async () => {
    process.env.GEMINI_API_KEY = "staged-test-key";
    const generationId = crypto.randomUUID();
    const initial = { ...evaluation.cases[0].request, mode: "staged", generationId };
    const quota = Object.assign(new Error(JSON.stringify({ error: { code: 429, message: "Quota exhausted",
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75.5s" }] } })), { status: 429 });
    const unavailable = Object.assign(new Error("Provider unavailable"), { status: 503 });
    generateContent.mockRejectedValueOnce(unavailable).mockResolvedValueOnce({ text: JSON.stringify(draft) })
      .mockRejectedValueOnce(quota).mockResolvedValueOnce({ text: JSON.stringify(clinical), candidates: [{ groundingMetadata: {
        webSearchQueries: ["private query"],
        groundingChunks: [{ web: { uri: "https://example.org/unused" } }, { web: { title: "Guidance", uri: "https://example.org/source" } }],
        groundingSupports: [{ segment: { text: "A supported claim." }, groundingChunkIndices: [1] }]
      } }] })
      .mockRejectedValueOnce(unavailable).mockResolvedValueOnce({ text: JSON.stringify(refined) });

    expect((await post(initial)).status).toBe(503);
    const candidateResponse = await post(initial);
    expect(candidateResponse.status).toBe(202);
    expect(candidateResponse.headers.get("Cache-Control")).toBe("no-store");
    const candidate = await candidateResponse.json();
    expect(candidate).toMatchObject({ generationId, nextStage: "clinical", model: "gemini-3.5-flash-lite" });
    expect(Buffer.from(candidate.continuation, "base64url").includes(Buffer.from(draft.correctAnswer))).toBe(false);

    const reviewRequest = { mode: "staged", continuation: candidate.continuation };
    const pausedReview = await post(reviewRequest);
    expect(pausedReview.status).toBe(429);
    expect(pausedReview.headers.get("Retry-After")).toBe("76");
    expect(generateContent).toHaveBeenCalledTimes(3);
    const reviewedResponse = await post(reviewRequest);
    expect(reviewedResponse.status).toBe(202);
    const reviewed = await reviewedResponse.json();
    expect(reviewed).toMatchObject({ generationId, nextStage: "refinement" });
    expect(generateContent.mock.calls[2][0].contents).toBe(generateContent.mock.calls[3][0].contents);

    const refinementRequest = { mode: "staged", continuation: reviewed.continuation };
    expect((await post(refinementRequest)).status).toBe(503);
    const final = await post(refinementRequest);
    expect(final.status).toBe(200);
    const question = clinicalQuestionSchema.parse(await final.json());
    expect(question).toMatchObject({ id: generationId, model: DEFAULT_GEMINI_DRAFT_MODEL, vignette: sample.vignette });
    expect(question.generationCalls).toEqual(["candidate", "clinical", "refinement"].map((stage, index) => {
      const [request] = generateContent.mock.calls[index * 2 + 1];
      return expect.objectContaining({
        call: index + 1, stage, model: request.model,
        prompt: request.contents, systemInstruction: request.config.systemInstruction,
        response: JSON.stringify([draft, clinical, refined][index])
      });
    }));
    expect(generateContent.mock.calls[4][0].contents).toBe(generateContent.mock.calls[5][0].contents);
    expect(generateContent.mock.calls[5][0].contents).toContain("Guidance https://example.org/source — A supported claim.");
    expect(generateContent.mock.calls[5][0].contents).not.toMatch(/private query|unused/);
    expect(generateContent.mock.calls.map(([arg]) => [arg.model, arg.config.thinkingConfig.thinkingLevel])).toEqual([
      [DEFAULT_GEMINI_DRAFT_MODEL, "LOW"], [DEFAULT_GEMINI_DRAFT_MODEL, "LOW"], ...Array(4).fill(["gemini-3.5-flash-lite", "LOW"])
    ]);
  });

  it("turns off rejected Search on the same model and remembers it for later calls", async () => {
    process.env.GEMINI_API_KEY = "staged-search-test-key";
    vi.stubEnv("GEMINI_DRAFT_MODEL", "configured-draft");
    vi.stubEnv("GEMINI_SUPPORT_MODEL", "configured-support");
    vi.stubEnv("GEMINI_ENABLE_GOOGLE_SEARCH", "true");
    const initial = { ...evaluation.cases[0].request, mode: "staged", generationId: crypto.randomUUID() };
    generateContent.mockResolvedValueOnce({ text: JSON.stringify(draft) })
      .mockRejectedValueOnce(Object.assign(new Error("Google Search grounding is not supported on the free tier"), { status: 400 }))
      .mockResolvedValue({ text: JSON.stringify(clinical) });
    const candidate = await (await post(initial)).json();
    const reviewRequest = { mode: "staged", continuation: candidate.continuation };
    expect((await post(reviewRequest)).status).toBe(202);
    expect((await post(reviewRequest)).status).toBe(202);
    expect(generateContent.mock.calls[0][0]).toMatchObject({ model: "configured-draft", config: { thinkingConfig: { thinkingLevel: "LOW" } } });
    expect(generateContent.mock.calls.slice(1).map(([arg]) => [arg.model, arg.config.thinkingConfig.thinkingLevel, arg.config.tools])).toEqual([
      ["configured-support", "LOW", [{ googleSearch: {} }, { codeExecution: {} }]],
      ["configured-support", "LOW", [{ codeExecution: {} }]],
      ["configured-support", "LOW", [{ codeExecution: {} }]]
    ]);
  });

  it.each([true, false])("keeps refinement deliverable when search is rejected or disabled (enabled=%s)", async (enabled) => {
    process.env.GEMINI_API_KEY = `refinement-search-${enabled}`;
    vi.stubEnv("GEMINI_ENABLE_GOOGLE_SEARCH", String(enabled));
    generateContent.mockResolvedValueOnce({ text: JSON.stringify(draft) }).mockResolvedValueOnce({ text: JSON.stringify(clinical) });
    if (enabled) generateContent.mockRejectedValueOnce(Object.assign(new Error("Google Search is not supported"), { status: 400 }));
    generateContent.mockResolvedValueOnce({ text: JSON.stringify(refined) });
    const initial = await (await post({ ...evaluation.cases[0].request, mode: "staged", generationId: crypto.randomUUID() })).json();
    const reviewed = await (await post({ mode: "staged", continuation: initial.continuation })).json();
    expect((await post({ mode: "staged", continuation: reviewed.continuation })).status).toBe(200);
    const calls = generateContent.mock.calls.map(([arg]) => arg.config);
    expect(calls).toHaveLength(enabled ? 4 : 3);
    if (enabled) expect(calls[2].tools).toEqual([{ googleSearch: {} }]);
    else expect(calls[1].tools).toEqual([{ codeExecution: {} }]);
    expect(calls.at(-1).tools).toBeUndefined();
    expect(calls.at(-1).systemInstruction).not.toContain("Search only");
  });

  it("rejects altered continuations before any provider call", async () => {
    process.env.GEMINI_API_KEY = "staged-invalid-test-key";
    generateContent.mockResolvedValueOnce({ text: JSON.stringify(draft) });
    const candidate = await (await post({ ...evaluation.cases[0].request, mode: "staged", generationId: crypto.randomUUID() })).json();
    const tampered = Buffer.from(candidate.continuation, "base64url");
    tampered[tampered.length - 1] ^= 1;
    const response = await post({ mode: "staged", continuation: tampered.toString("base64url") });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_CONTINUATION" } });
    expect(generateContent).toHaveBeenCalledOnce();
  });

  it("rejects unsupported methods", async () => {
    const response = await handler(new Request("http://localhost/api/questions/generate", { method: "GET" }));
    expect(response.status).toBe(405);
  });

  it("returns an actionable error when the server key is missing", async () => {
    delete process.env.GEMINI_API_KEY;
    const response = await handler(new Request("http://localhost/api/questions/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topicId: "cardio.acs", model: "gemini-4-hydrogen", avoidSignatures: [] })
    }));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "MISSING_API_KEY" } });
  });
});
