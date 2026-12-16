import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClinicalQuestion, GenerateQuestionRequest, GenerationCheckpoint, PendingGeneration, QuestionGenerationDiagnostic, QuestionQualityWarning } from "../lib/contracts";
import type { LocalStudyRepository } from "../db/repository";
import { makeQuestion } from "../test/fixtures";
import { ApiError, formatApiError, QUEUE_TARGET, QuestionQueueService } from "./questionQueue";
import { focusKey, sameStudyFocus, type StudyFocus } from "../lib/studyFocus";

function makeRepository(initial: ClinicalQuestion[] = []) {
  const questions = [...initial];
  const settings = new Map<string, unknown>();
  const runs = new Map<string, PendingGeneration>();
  const enqueue = vi.fn(async (question: ClinicalQuestion) => { questions.push(question); });
  const logGeneration = vi.fn(async (_event: unknown) => undefined);
  return {
    questions,
    getStudyFocus: vi.fn<() => Promise<StudyFocus>>(async () => null),
    getFreshCount: vi.fn(async (focus: StudyFocus = null) => questions.filter((q) => sameStudyFocus(q.generationFocus, focus)).length),
    getQueuedTopicIds: vi.fn(async () => questions.map((question) => question.topicId)),
    getRecentCompletedQuestions: vi.fn(async () => []),
    getRecentGeneratedQuestions: vi.fn(async () => questions.slice(-5).reverse()),
    getSetting: vi.fn(async (key: string, fallback: unknown) => settings.get(key) ?? fallback),
    setSetting: vi.fn(async (key: string, value: unknown) => { settings.set(key, value); }),
    getPendingGeneration: vi.fn(async (focus: StudyFocus) => runs.get(focusKey(focus))),
    beginGeneration: vi.fn(async (focus: StudyFocus, input: GenerateQuestionRequest) => {
      const key = focusKey(focus);
      const pending = runs.get(key) ?? { generationId: crypto.randomUUID(), input };
      runs.set(key, pending);
      return pending;
    }),
    updatePendingGeneration: vi.fn(async (focus: StudyFocus, previous: PendingGeneration, checkpoint?: GenerationCheckpoint) => {
      if (checkpoint) runs.set(focusKey(focus), { ...previous, checkpoint });
      else runs.delete(focusKey(focus));
    }),
    completeGeneration: vi.fn(async (focus: StudyFocus, previous: PendingGeneration, question: ClinicalQuestion, event: unknown) => {
      if (runs.get(focusKey(focus)) !== previous) return false;
      runs.delete(focusKey(focus));
      await enqueue(question);
      await logGeneration(event);
      return true;
    }),
    getSamplingContext: vi.fn(async () => ({ questions, objectiveStats: {} })),
    enqueue,
    logGeneration
  };
}

describe("QuestionQueueService", () => {
  it("fills a separate custom queue with its saved objective and empty constraints", async () => {
    const focus = { discipline: "custom" as const, goalId: crypto.randomUUID(),
      originalGoal: "Hyponatremia", objective: "Interpret hyponatremia and choose initial care." };
    const other = { ...focus, goalId: crypto.randomUUID() };
    const repository = makeRepository([makeQuestion(), makeQuestion({ generationFocus: other })]);
    repository.getStudyFocus.mockResolvedValue(focus);
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const input = JSON.parse(init.body);
      expect(input.customGoal).toEqual(focus);
      expect(input.blueprint).toEqual({ discipline: "custom", physicianActivity: "", careDimension: "", cognitiveTask: "", mccObjectiveIds: [] });
      return new Response(JSON.stringify(makeQuestion({ topicId: input.topicId, topicTitle: focus.originalGoal,
        category: "custom", blueprint: input.blueprint, enablingObjectiveId: "" })));
    }));
    await new QuestionQueueService(repository as unknown as LocalStudyRepository).fill();
    expect(fetch).toHaveBeenCalledTimes(QUEUE_TARGET);
    expect(await repository.getFreshCount(focus)).toBe(QUEUE_TARGET);
    expect(await repository.getFreshCount(other)).toBe(1);
    expect(await repository.getFreshCount(null)).toBe(1);
  });

  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it("keeps an in-flight response in its original scope and fills the new focus", async () => {
    const focused = { discipline: "medicine" as const, objectiveId: "14" };
    let focus: StudyFocus = null;
    const repository = makeRepository([
      ...Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()),
      ...Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion({ generationFocus: focused }))
    ]);
    repository.getStudyFocus.mockImplementation(async () => focus);
    let finishFirst!: () => void;
    const firstResponse = new Promise<void>((resolve) => { finishFirst = resolve; });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const input = JSON.parse(String(init.body));
      requests.push(input);
      if (requests.length === 1) { firstStarted(); await firstResponse; }
      return new Response(JSON.stringify(makeQuestion({ topicId: input.topicId, blueprint: input.blueprint })), { status: 200 });
    }));
    const service = new QuestionQueueService(repository as unknown as LocalStudyRepository);
    const progress = vi.fn();
    const filling = service.fill(progress);
    await started;
    focus = focused;
    const coalesced = service.fill();
    expect(coalesced).toBe(filling);
    finishFirst();
    await filling;
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ topicId: "mcc.14", blueprint: { discipline: "medicine", mccObjectiveIds: ["14"] } });
    expect(requests[1]).not.toHaveProperty("generationFocus");
    expect(repository.questions[2 * (QUEUE_TARGET - 1)].generationFocus).toBeUndefined();
    expect(repository.questions[2 * (QUEUE_TARGET - 1) + 1].generationFocus).toEqual(focused);
    expect(await repository.getFreshCount()).toBe(QUEUE_TARGET);
    expect(await repository.getFreshCount(focused)).toBe(QUEUE_TARGET);
    expect(progress).toHaveBeenLastCalledWith({ ready: QUEUE_TARGET, target: QUEUE_TARGET, generating: false, focus: focused });
  });

  it("continues a newly selected scope when the previous request fails", async () => {
    const focused = { discipline: "medicine" as const };
    let focus: StudyFocus = focused;
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET }, () => makeQuestion()));
    repository.getStudyFocus.mockImplementation(async () => focus);
    vi.stubGlobal("fetch", vi.fn(async () => {
      focus = null;
      return new Response(JSON.stringify({ error: { code: "GENERATION_FAILED", message: "Old failure" } }), { status: 502 });
    }));
    await new QuestionQueueService(repository as unknown as LocalStudyRepository).fill();
    expect(fetch).toHaveBeenCalledOnce();
    expect(repository.logGeneration).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error", generationFocus: focused }));
  });

  it("uses the current focus after waiting for the browser generation lock", async () => {
    const focus = { discipline: "pediatrics" as const };
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET }, () => makeQuestion({ generationFocus: focus })));
    let enterLock!: () => void;
    const gate = new Promise<void>((resolve) => { enterLock = resolve; });
    const request = vi.fn(async (_name: string, task: () => Promise<void>) => { await gate; await task(); });
    vi.stubGlobal("navigator", { locks: { request } });
    vi.stubGlobal("fetch", vi.fn());
    const filling = new QuestionQueueService(repository as unknown as LocalStudyRepository).fill();
    repository.getStudyFocus.mockResolvedValue(focus);
    enterLock();
    await filling;
    expect(request).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(repository.getFreshCount).toHaveBeenCalledWith(focus);
  });

  it("fills the queue to exactly three questions with server-owned model routing", async () => {
    const repository = makeRepository();
    let count = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      count += 1;
      const input = JSON.parse(String(init.body));
      expect(input).toMatchObject({ mode: "staged", generationId: expect.any(String) });
      expect(input).not.toHaveProperty("model");
      return new Response(JSON.stringify(makeQuestion({
        topicId: input.topicId,
        blueprint: input.blueprint,
        topicTitle: "Generated topic",
        vignetteSignature: `generated-scenario-${count}`
      })), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const service = new QuestionQueueService(repository as unknown as LocalStudyRepository);
    await service.fill();
    expect(repository.questions).toHaveLength(QUEUE_TARGET);
    expect(fetch).toHaveBeenCalledTimes(QUEUE_TARGET);
    expect(repository.getSamplingContext).toHaveBeenCalledTimes(QUEUE_TARGET);
    expect(repository.logGeneration).toHaveBeenCalledWith(expect.objectContaining({
      model: "gemini-4-hydrogen", outcome: "success", blueprint: expect.any(Object),
      promptVersion: expect.any(String), curriculumVersion: expect.any(String)
    }));
  });

  it("shares concurrent fill calls and only tops up the deficit", async () => {
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 2 }, (_, index) => makeQuestion({ vignetteSignature: `existing-${index}` })));
    let count = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      count += 1;
      const input = JSON.parse(String(init.body));
      return new Response(JSON.stringify(makeQuestion({ topicId: input.topicId, blueprint: input.blueprint, vignetteSignature: `top-up-${count}` })), { status: 200 });
    }));
    const service = new QuestionQueueService(repository as unknown as LocalStudyRepository);
    await Promise.all([service.fill(), service.fill()]);
    expect(repository.questions).toHaveLength(QUEUE_TARGET);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports a saved question before a later refill failure", async () => {
    const repository = makeRepository();
    const progress = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      if (repository.questions.length) throw new Error("Later request failed");
      const input = JSON.parse(String(init.body));
      return new Response(JSON.stringify(makeQuestion({ topicId: input.topicId, blueprint: input.blueprint })));
    }));
    await expect(new QuestionQueueService(repository as unknown as LocalStudyRepository).fill(progress)).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(progress).toHaveBeenCalledWith({ ready: 1, target: QUEUE_TARGET, generating: true, focus: null, generationSucceeded: true, qualityWarnings: [] });
    expect(repository.questions).toHaveLength(1);
  });

  it("keeps the selection after a candidate 503 and retries it after the cooldown", async () => {
    const at = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "GENERATION_FAILED", message: "Unavailable" } }), { status: 502 })));
    const service = new QuestionQueueService(repository as unknown as LocalStudyRepository);
    await expect(service.fill()).rejects.toMatchObject({ message: "Unavailable", retry: { stage: "candidate", retryAt: at + 5_500 } });
    expect(repository.questions).toHaveLength(QUEUE_TARGET - 1);
    expect(repository.logGeneration).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error", blueprint: expect.any(Object) }));
    const first = vi.mocked(fetch).mock.calls[0][1]?.body;
    await expect(service.fill()).rejects.toThrow("Unavailable");
    expect(fetch).toHaveBeenCalledOnce();
    clock.mockReturnValue(at + 5_500);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.body).toBe(first);
      const input = JSON.parse(String(init.body));
      return new Response(JSON.stringify(makeQuestion({ topicId: input.topicId, blueprint: input.blueprint })), { status: 200 });
    }));
    await service.fill();
    expect(repository.questions).toHaveLength(QUEUE_TARGET);
  });

  it("retries the saved stage immediately once and advances backoff if it fails again", async () => {
    const at = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(at);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()));
    const { topicId, blueprint, enablingObjectiveId } = makeQuestion();
    const pending = await repository.beginGeneration(null, { topicId, blueprint, enablingObjectiveId, avoidSignatures: [] });
    await repository.updatePendingGeneration(null, pending, { generationId: pending.generationId,
      nextStage: "clinical", continuation: "saved-draft", model: "gemini-3.5-flash-lite" });
    const provider = vi.fn(async () => Response.json({ error: { code: "QUOTA_EXHAUSTED", message: "Quota exhausted" } }, { status: 429 }));
    vi.stubGlobal("fetch", provider);
    const service = new QuestionQueueService(repository as unknown as LocalStudyRepository);
    const paused = { stage: "clinical" as const, retryAt: at + 60_000 };

    await expect(service.fill()).rejects.toMatchObject({ retry: paused });
    await expect(service.fill()).rejects.toMatchObject({ retry: paused });
    expect(provider).toHaveBeenCalledOnce();

    const override = { ...paused, focus: null };
    const nextPause = { stage: "clinical", retryAt: at + 300_000 };
    await expect(service.fill(undefined, override)).rejects.toMatchObject({ retry: nextPause });
    expect(provider).toHaveBeenCalledTimes(2);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual({ mode: "staged", continuation: "saved-draft" });
    }

    await expect(service.fill()).rejects.toMatchObject({ retry: nextPause });
    await expect(service.fill(undefined, override)).rejects.toMatchObject({ retry: nextPause });
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it("restores a draft and review across fills, focus changes, and tab lock handoff", async () => {
    const at = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const alternate = { discipline: "medicine" as const, objectiveId: "14" };
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()));
    const repo = repository as unknown as LocalStudyRepository;
    let lock = Promise.resolve();
    vi.stubGlobal("navigator", { onLine: true, locks: { request: (_name: string, task: () => Promise<void>) => {
      const queued = lock.then(task);
      lock = queued.catch(() => undefined);
      return queued;
    } } });
    const provider = vi.fn(async (_url: string, init: RequestInit) => {
      const input = JSON.parse(String(init.body));
      const current = await repository.getPendingGeneration(null);
      if (input.generationId && input.generationId !== current?.generationId) {
        return Response.json(makeQuestion({ topicId: input.topicId, blueprint: input.blueprint }));
      }
      const generationId = current!.generationId;
      const model = "gemini-3.5-flash-lite";
      switch (provider.mock.calls.length) {
        case 1:
          return Response.json({ generationId, nextStage: "clinical", continuation: "draft", model }, { status: 202 });
        case 2:
          expect(input).toEqual({ mode: "staged", continuation: "draft" });
          return Response.json({ error: { code: "QUOTA_EXHAUSTED", message: "Quota exhausted" } }, { status: 429, headers: { "Retry-After": "120" } });
        case 6:
          expect(input.continuation).toBe("draft");
          return Response.json({ generationId, nextStage: "refinement", continuation: "review", model }, { status: 202 });
        case 7:
          expect(input.continuation).toBe("review");
          return new Response("upstream unavailable", { status: 503 });
        default:
          expect(input.continuation).toBe("review");
          return Response.json(makeQuestion({ id: generationId, topicId: current!.input.topicId, blueprint: current!.input.blueprint }));
      }
    });
    vi.stubGlobal("fetch", provider);

    await expect(new QuestionQueueService(repo).fill()).rejects.toMatchObject({ retry: { stage: "clinical", retryAt: at + 120_000 } });
    repository.getStudyFocus.mockResolvedValue(alternate);
    await new QuestionQueueService(repo).fill();
    expect(provider).toHaveBeenCalledTimes(5);
    repository.getStudyFocus.mockResolvedValue(null);
    await expect(new QuestionQueueService(repo).fill()).rejects.toMatchObject({ retry: { stage: "clinical", retryAt: at + 120_000 } });
    expect(provider).toHaveBeenCalledTimes(5);
    clock.mockReturnValue(at + 120_000);
    await expect(new QuestionQueueService(repo).fill()).rejects.toMatchObject({ retry: { stage: "refinement", retryAt: at + 125_000 } });
    clock.mockReturnValue(at + 125_000);
    await Promise.all([new QuestionQueueService(repo).fill(), new QuestionQueueService(repo).fill()]);
    expect(provider).toHaveBeenCalledTimes(8);
    expect(repository.beginGeneration).toHaveBeenCalledTimes(4);
    expect(await repository.getPendingGeneration(null)).toBeUndefined();
    expect(await repository.getFreshCount(null)).toBe(QUEUE_TARGET);
  });

  it("preserves logged validation codes and issue messages for status display", async () => {
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()));
    const diagnostic: QuestionGenerationDiagnostic = {
      stage: "refinement", category: "schema", code: "INVALID_REFINEMENT",
      issues: [{ path: ["distractors", 0, "hint"], code: "too_small", message: "Too small: expected string to have >=15 characters" }],
      issueCount: 1, truncated: false
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: {
      code: "INVALID_REFINEMENT", message: "INVALID_REFINEMENT", diagnostic
    } }), { status: 502 })));
    await expect(new QuestionQueueService(repository as unknown as LocalStudyRepository).fill()).rejects.toMatchObject({
      code: "INVALID_REFINEMENT", diagnostic
    });
    const error = new ApiError("INVALID_REFINEMENT", "INVALID_REFINEMENT", 502, diagnostic);
    expect(formatApiError(error)).toBe("refinement/schema: distractors.0.hint: Too small: expected string to have >=15 characters (HTTP 502)");
    expect(repository.logGeneration).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error", code: "INVALID_REFINEMENT" }));
  });

  it("persists successful QC warnings without adding them to the stored question", async () => {
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()));
    const warning: QuestionQualityWarning = {
      requestId: "request-id", stage: "refinement", category: "quality", code: "BLUEPRINT_MISMATCH",
      issues: [{ path: [], code: "BLUEPRINT_MISMATCH", message: "The stem must directly test risk_stratification." }],
      issueCount: 1, truncated: false
    };
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const input = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ ...makeQuestion({ topicId: input.topicId, blueprint: input.blueprint }), qualityWarnings: [warning] }));
    }));
    const progress = vi.fn();
    await new QuestionQueueService(repository as unknown as LocalStudyRepository).fill(progress);
    expect(repository.logGeneration).toHaveBeenCalledWith(expect.objectContaining({ outcome: "success", qualityWarnings: [warning] }));
    expect(repository.questions.at(-1)).not.toHaveProperty("qualityWarnings");
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ generationSucceeded: true, qualityWarnings: [warning] }));
  });

  it("lets an existing larger queue drain without deleting questions or generating more", async () => {
    const repository = makeRepository(Array.from({ length: 10 }, () => makeQuestion()));
    vi.stubGlobal("fetch", vi.fn());
    await new QuestionQueueService(repository as unknown as LocalStudyRepository).fill();
    expect(repository.questions).toHaveLength(10);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps complete questions with topic and blueprint mismatches and records warnings", async () => {
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(makeQuestion({
      topicId: "wrong-topic",
      blueprint: { ...makeQuestion().blueprint, discipline: "surgery", physicianActivity: "management", careDimension: "acute", cognitiveTask: "initial_stabilization" }
    })), { status: 200 })));
    const progress = vi.fn();
    await new QuestionQueueService(repository as unknown as LocalStudyRepository).fill(progress);
    expect(repository.enqueue).toHaveBeenCalledOnce();
    expect(repository.questions.at(-1)?.topicId).toBe("wrong-topic");
    expect(repository.logGeneration).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "success",
      qualityWarnings: expect.arrayContaining([
        expect.objectContaining({ code: "TOPIC_MISMATCH" }),
        expect.objectContaining({ code: "BLUEPRINT_MISMATCH" })
      ])
    }));
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({
      generationSucceeded: true,
      qualityWarnings: expect.arrayContaining([
        expect.objectContaining({ code: "TOPIC_MISMATCH" }),
        expect.objectContaining({ code: "BLUEPRINT_MISMATCH" })
      ])
    }));
  });

  it("shows provider messages and HTTP status without exposing the internal code", () => {
    expect(formatApiError(new ApiError("QUOTA_EXHAUSTED", "Provider returned HTTP 429 (quota or rate limit): daily quota exhausted", 429)))
      .toBe("Provider returned HTTP 429 (quota or rate limit): daily quota exhausted");
    expect(formatApiError(new ApiError("GENERATION_FAILED", "Provider rejected the model request", 503)))
      .toBe("Provider rejected the model request (HTTP 503)");
  });

  it("shows the underlying network error when no HTTP response exists", async () => {
    const repository = makeRepository(Array.from({ length: QUEUE_TARGET - 1 }, () => makeQuestion()));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Network connection reset"); }));
    await expect(new QuestionQueueService(repository as unknown as LocalStudyRepository).fill())
      .rejects.toMatchObject({ code: "NETWORK_ERROR", message: "Network connection reset" });
  });
});
