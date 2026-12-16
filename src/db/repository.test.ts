import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Dexie from "dexie";
import { IWorldDatabase } from "./database";
import { LocalStudyRepository } from "./repository";
import { makeQuestion } from "../test/fixtures";
import type { Encounter, QuestionQualityWarning } from "../lib/contracts";

describe("LocalStudyRepository", () => {
  let database: IWorldDatabase;
  let repository: LocalStudyRepository;

  beforeEach(() => {
    database = new IWorldDatabase(`test-${crypto.randomUUID()}`);
    repository = new LocalStudyRepository(database);
  });

  afterEach(async () => database.delete());

  it("atomically commits one finished question across IndexedDB connections and keeps other drafts", async () => {
    const secondConnection = new IWorldDatabase(database.name);
    const secondTab = new LocalStudyRepository(secondConnection);
    const { topicId, blueprint, enablingObjectiveId, model } = makeQuestion();
    const input = { topicId, blueprint, enablingObjectiveId, avoidSignatures: [] };
    const focused = { discipline: "medicine" as const };
    try {
      const [first, raced] = await Promise.all([repository.beginGeneration(null, input), secondTab.beginGeneration(null, input)]);
      expect(first).toEqual(raced);
      const draft = { generationId: first.generationId, nextStage: "clinical" as const, continuation: "draft", model };
      const review = { ...draft, nextStage: "refinement" as const, continuation: "review" };
      await repository.updatePendingGeneration(null, first, draft);
      const reviewed = (await secondTab.getPendingGeneration(null))!;
      expect(reviewed.checkpoint).toEqual(draft);
      await secondTab.updatePendingGeneration(null, reviewed, review);
      await repository.updatePendingGeneration(null, first, draft);
      const saved = (await repository.getPendingGeneration(null))!;
      expect(saved.checkpoint).toEqual(review);
      const otherRun = await repository.beginGeneration(focused, input);
      const question = makeQuestion({ id: first.generationId });
      const event = { topicId, model, outcome: "success" as const };
      const commits = await Promise.all([repository.completeGeneration(null, saved, question, event),
        secondTab.completeGeneration(null, saved, question, event)]);
      expect(commits.sort()).toEqual([false, true]);
      expect(await database.queueItems.count()).toBe(1);
      expect(await database.generationEvents.count()).toBe(1);
      expect(await secondTab.getPendingGeneration(null)).toBeUndefined();
      expect(await secondTab.getPendingGeneration(focused)).toEqual(otherRun);
    } finally {
      secondConnection.close();
    }
  });


  it("restores custom focus and queue without adding custom questions to MCC statistics", async () => {
    const focus = { discipline: "custom" as const, goalId: crypto.randomUUID(),
      originalGoal: "Hyponatremia", objective: "Compare causes and initial treatment of hyponatremia." };
    const question = makeQuestion({ topicId: `custom:${focus.goalId}`, topicTitle: focus.originalGoal,
      category: "custom", enablingObjectiveId: "", generationFocus: focus,
      blueprint: { discipline: "custom", physicianActivity: "", careDimension: "", cognitiveTask: "", mccObjectiveIds: [] } });
    await repository.setStudyFocus(focus);
    await repository.setSetting("lastCustomFocus", focus);
    await repository.enqueue(question);
    const restored = new LocalStudyRepository(database);
    expect(await restored.getStudyFocus()).toEqual(focus);
    expect(await restored.getSetting("lastCustomFocus", null)).toEqual(focus);
    expect(await restored.getQuestionById(question.id)).toEqual(question);
    expect(await restored.getFreshCount(focus)).toBe(1);
    expect(await restored.getFreshCount(null)).toBe(0);
    const encounter = await restored.beginEncounter(question, "fresh");
    await restored.revealAnswer(encounter.id);
    expect((await restored.getSamplingContext()).objectiveStats).toEqual({});
  });

  it("loads stored version-two questions containing the legacy duplicate rationale", async () => {
    const question = makeQuestion();
    const legacy = { ...question, shortExplanation: question.options[0].explanation };
    await database.questions.put(legacy);
    const loaded = await repository.getQuestionById(question.id);
    expect(loaded?.options).toEqual(question.options);
    expect(loaded?.schemaVersion).toBe(2);
  });

  it("persists one feedback vote per question, restores it and joins provenance", async () => {
    const question = makeQuestion();
    await repository.enqueue(question);
    const encounter = await repository.beginEncounter(question, "fresh");
    await expect(repository.setQuestionFeedback(question.id, encounter.id, "up")).rejects.toThrow(/completed/);
    await repository.revealAnswer(encounter.id);
    await repository.setQuestionFeedback(question.id, encounter.id, "up");
    const first = await new LocalStudyRepository(database).getQuestionFeedback(question.id);
    expect(first?.rating).toBe("up");
    await repository.setQuestionFeedback(question.id, encounter.id, "down");
    expect(await database.questionFeedback.count()).toBe(1);
    expect(await repository.getQuestionFeedback(question.id)).toMatchObject({ rating: "down", createdAt: first?.createdAt });
    const [review] = await repository.getQuestionFeedbackReviewData();
    expect(review.question?.promptVersion).toBe(question.promptVersion);
    expect(review.encounter?.revealedAnswer).toBe(true);
    await expect(repository.setQuestionFeedback("other", encounter.id, "down")).rejects.toThrow();
    await repository.setQuestionFeedback(question.id, encounter.id, null);
    expect(await repository.getQuestionFeedback(question.id)).toBeUndefined();
  });

  it("adds feedback storage while preserving a version-one study database", async () => {
    const name = `migration-${crypto.randomUUID()}`;
    const legacy = new Dexie(name);
    legacy.version(1).stores({
      questions: "id, topicId, generatedAt, vignetteSignature", queueItems: "id, &questionId, topicId, createdAt",
      encounters: "id, questionId, topicId, mode, startedAt, completedAt, [questionId+mode]",
      settings: "key", generationEvents: "id, timestamp, topicId, outcome"
    });
    const question = makeQuestion();
    await legacy.table("questions").put(question);
    await legacy.table("settings").put({ key: "selectedModel", value: "gemini-3.8-flash" });
    await legacy.table("queueItems").put({ id: "queued", questionId: question.id, topicId: question.topicId, createdAt: new Date().toISOString() });
    legacy.close();
    const upgraded = new IWorldDatabase(name);
    try {
      expect(await upgraded.questions.get(question.id)).toEqual(question);
      expect((await upgraded.settings.get("selectedModel"))?.value).toBe("gemini-3.8-flash");
      expect(await upgraded.queueItems.count()).toBe(1);
      expect(await upgraded.questionFeedback.count()).toBe(0);
    } finally { await upgraded.delete(); }
  });

  it("persists valid focus and resets invalid settings with a one-time notice", async () => {
    expect(await repository.getStudyFocus()).toBeNull();
    const focus = { discipline: "medicine" as const, objectiveId: "14" };
    await repository.setStudyFocus(focus);
    expect(await new LocalStudyRepository(database).getStudyFocus()).toEqual(focus);
    await expect(repository.setStudyFocus({ discipline: "medicine", objectiveId: "3-1" })).rejects.toThrow();
    await repository.setSetting("studyFocus", { discipline: "medicine", objectiveId: "removed" });
    expect(await repository.getStudyFocus()).toBeNull();
    expect(await database.settings.get("studyFocus")).toEqual({ key: "studyFocus", value: null });
    expect(await repository.takeStudyFocusResetNotice()).toBe(true);
    expect(await repository.takeStudyFocusResetNotice()).toBe(false);
  });

  it("persists manual review mode separately from focus", async () => {
    expect(await repository.getManualReviewMode()).toBe(false);
    const focus = { discipline: "psychiatry" as const };
    await repository.setStudyFocus(focus);
    await repository.setManualReviewMode(true);
    const restored = new LocalStudyRepository(database);
    expect(await restored.getManualReviewMode()).toBe(true);
    expect(await restored.getStudyFocus()).toEqual(focus);
    await restored.setManualReviewMode(false);
    expect(await repository.getManualReviewMode()).toBe(false);
  });

  it("randomly selects saved misses and reveals, excluding the current miss when alternatives exist", async () => {
    const missed = makeQuestion({ topicTitle: "Missed question" });
    const revealed = makeQuestion({ topicTitle: "Revealed question" });
    const correct = makeQuestion({ topicTitle: "Correct question" });
    await database.questions.bulkPut([missed, revealed, correct]);
    const missedAttempt = await repository.beginEncounter(missed, "fresh");
    await repository.recordSelection(missedAttempt.id, "B", false);
    await repository.recordSelection(missedAttempt.id, "A", true);
    const revealedAttempt = await repository.beginEncounter(revealed, "fresh");
    await repository.revealAnswer(revealedAttempt.id);
    const correctAttempt = await repository.beginEncounter(correct, "fresh");
    await repository.recordSelection(correctAttempt.id, "A", true);
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(await repository.getRandomMissedQuestion()).toEqual(missed);
    expect(await repository.getRandomMissedQuestion(missed.id)).toEqual(revealed);
    expect(await repository.getRandomMissedQuestion(correct.id)).toEqual(missed);
  });

  it("returns no manual review question when there are no saved misses", async () => {
    const correct = makeQuestion();
    await database.questions.put(correct);
    const attempt = await repository.beginEncounter(correct, "fresh");
    await repository.recordSelection(attempt.id, "A", true);
    expect(await repository.getRandomMissedQuestion()).toBeUndefined();
  });

  it("preserves inactive queues and filters coverage before taking its rolling window", async () => {
    const focus = { discipline: "medicine" as const, objectiveId: "14" };
    const otherFocus = { discipline: "medicine" as const };
    const mixed = makeQuestion({ generatedAt: "2026-01-01T00:00:00Z" });
    const focused = Array.from({ length: 201 }, (_, index) => makeQuestion({
      generationFocus: focus, generatedAt: new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString()
    }));
    const other = makeQuestion({ generationFocus: otherFocus });
    await repository.enqueue(mixed);
    await repository.enqueue(focused[0]);
    await repository.enqueue(other);
    await database.questions.bulkPut(focused);
    expect((await repository.getFreshQuestions()).map((q) => q.id)).toEqual([mixed.id]);
    expect((await repository.getFreshQuestions(focus)).map((q) => q.id)).toEqual([focused[0].id]);
    expect(await repository.getFreshCount(otherFocus)).toBe(1);
    expect((await repository.getSamplingContext()).questions.map((q) => q.id)).toEqual([mixed.id]);
    expect((await repository.getSamplingContext(focus)).questions.map((q) => q.id)).toEqual(focused.slice(1).map((q) => q.id));
    const encounter = await repository.beginEncounter(focused[0], "fresh");
    await repository.recordSelection(encounter.id, "B", false);
    expect((await repository.getSamplingContext()).objectiveStats["14"]).toMatchObject({ attempts: 1, errors: 1 });
    expect((await repository.getSamplingContext(focus)).objectiveStats["14"]).toMatchObject({ attempts: 1, errors: 1 });
    expect((await repository.getCorrectRates()).recent20).toEqual({ correct: 0, total: 1 });
  });

  it("restores saved encounters without changing queue, timestamps, or statistics", async () => {
    const question = makeQuestion();
    await repository.enqueue(question);
    const first = await repository.beginEncounter(question, "fresh");
    const completed = await repository.recordSelection(first.id, "A", true);
    await repository.removeFromQueue(question.id);
    const review = await repository.beginEncounter(question, "review");
    await database.encounters.update(review.id, { startedAt: "2099-01-01T00:00:00Z" });
    const before = {
      encounters: await database.encounters.toArray(), queue: await database.queueItems.toArray(),
      rates: await repository.getCorrectRates(), sampling: await repository.getSamplingContext()
    };
    expect(await repository.getQuestionById(question.id)).toEqual(question);
    expect(await repository.getSavedEncounter(question.id, first.id)).toEqual(completed);
    expect((await repository.getSavedEncounter(question.id))?.id).toBe(review.id);
    expect((await repository.getRecentQuestionTopics())[0].encounterId).toBe(first.id);
    expect({
      encounters: await database.encounters.toArray(), queue: await database.queueItems.toArray(),
      rates: await repository.getCorrectRates(), sampling: await repository.getSamplingContext()
    }).toEqual(before);
  });

  it("never restores an encounter belonging to another question", async () => {
    const first = makeQuestion();
    const second = makeQuestion();
    const own = await repository.beginEncounter(first, "fresh");
    const foreign = await repository.beginEncounter(second, "fresh");
    expect(await repository.getSavedEncounter(first.id, foreign.id)).toEqual(own);
    expect(await repository.getSavedEncounter("missing", foreign.id)).toBeUndefined();
    expect(await repository.getSavedEncounter(first.id, "deleted-encounter")).toEqual(own);
  });

  it("rejects missing, obsolete, and invalid saved question records", async () => {
    const obsolete = { ...makeQuestion(), schemaVersion: 1 };
    const invalid = { ...makeQuestion(), blueprint: undefined };
    await database.table("questions").bulkPut([obsolete, invalid]);
    expect(await repository.getQuestionById("missing")).toBeUndefined();
    expect(await repository.getQuestionById(obsolete.id)).toBeUndefined();
    expect(await repository.getQuestionById(invalid.id)).toBeUndefined();
  });

  it("serializes concurrent encounter creation", async () => {
    const question = makeQuestion();
    await repository.enqueue(question);
    const encounters = await Promise.all(Array.from({ length: 5 }, () => repository.beginEncounter(question, "fresh")));
    expect(new Set(encounters.map((encounter) => encounter.id)).size).toBe(1);
    expect(await database.encounters.count()).toBe(1);
  });

  it("returns the latest 20 unique valid completed questions, including reveals and reviews", async () => {
    const questions = Array.from({ length: 23 }, (_, index) => makeQuestion({ id: `question-${index}` }));
    await database.questions.bulkPut(questions);
    const base = await repository.beginEncounter(questions[0], "fresh");
    await database.encounters.clear();
    const completed = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
    await database.encounters.bulkPut(questions.map((question, index) => ({
      ...base, id: `encounter-${index}`, questionId: question.id, completedAt: completed(index),
      revealedAnswer: true
    })).reverse());
    await database.encounters.bulkPut([
      { ...base, id: "review", mode: "review", questionId: questions[0].id, completedAt: completed(30) },
      { ...base, id: "missing", questionId: "missing", completedAt: completed(31) },
      { ...base, id: "unfinished", questionId: questions[1].id, startedAt: completed(32) }
    ]);
    await database.questions.update(questions[22].id, { blueprint: undefined } as never);
    const result = await repository.getRecentQuestionTopics();
    expect(result.map((question) => question.id)).toEqual([questions[0].id, ...questions.slice(3, 22).reverse().map((question) => question.id)]);
    expect(await repository.getRecentQuestionTopics(2)).toHaveLength(2);
  });

  it("reports first-try results from the latest completion and treats reveals as incorrect", async () => {
    const question = makeQuestion();
    await database.questions.put(question);
    const fresh = await repository.beginEncounter(question, "fresh");
    await repository.recordSelection(fresh.id, "B", false);
    await repository.recordSelection(fresh.id, "A", true);
    expect((await repository.getRecentQuestionTopics())[0].outcome).toBe("incorrect");
    const review = await repository.beginEncounter(question, "review");
    await repository.recordSelection(review.id, "A", true);
    await database.encounters.update(review.id, { completedAt: "2099-01-01T00:00:00Z" });
    expect((await repository.getRecentQuestionTopics())[0].outcome).toBe("correct");
    await database.encounters.update(review.id, { revealedAnswer: true });
    expect((await repository.getRecentQuestionTopics())[0].outcome).toBe("incorrect");
    await database.encounters.update(review.id, { revealedAnswer: false, firstAttemptCorrect: undefined });
    expect((await repository.getRecentQuestionTopics())[0].outcome).toBe("unknown");
  });

  it("returns empty correct rates without answer history", async () => {
    expect(await repository.getCorrectRates()).toEqual({
      lastHour: { correct: 0, total: 0 }, last24Hours: { correct: 0, total: 0 },
      recent20: { correct: 0, total: 0 }, recent100: { correct: 0, total: 0 }
    });
  });

  it("uses the newest 20 and 100 eligible encounters by start time", async () => {
    const base = await repository.beginEncounter(makeQuestion(), "fresh");
    const rows: Encounter[] = Array.from({ length: 110 }, (_, i) => ({
      ...base,
      id: `encounter-${i}`,
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      firstAttemptCorrect: i < 100
    }));
    // Insertion order must not determine which outcomes enter the windows.
    await database.encounters.clear();
    await database.encounters.bulkPut(rows.reverse());
    await database.encounters.bulkPut([
      { ...base, id: "unanswered", startedAt: "2027-01-01T00:00:00Z" },
      { ...base, id: "review", mode: "review", firstAttemptCorrect: true, startedAt: "2027-01-01T00:00:01Z" }
    ]);
    expect(await repository.getCorrectRates()).toEqual({
      lastHour: { correct: 0, total: 0 }, last24Hours: { correct: 0, total: 0 },
      recent20: { correct: 10, total: 20 }, recent100: { correct: 90, total: 100 }
    });
  });

  it("scores first tries and reveals once, including unfinished wrong answers", async () => {
    const correct = await repository.beginEncounter(makeQuestion(), "fresh");
    await repository.recordSelection(correct.id, "A", true);
    const retry = await repository.beginEncounter(makeQuestion(), "fresh");
    await repository.recordSelection(retry.id, "B", false);
    await repository.recordSelection(retry.id, "A", true);
    const revealed = await repository.beginEncounter(makeQuestion(), "fresh");
    await repository.revealAnswer(revealed.id);
    const wrong = await repository.beginEncounter(makeQuestion(), "fresh");
    await repository.recordSelection(wrong.id, "B", false);
    const review = await repository.beginEncounter(makeQuestion(), "review");
    await repository.recordSelection(review.id, "A", true);
    await repository.beginEncounter(makeQuestion(), "fresh");
    expect(await repository.getCorrectRates()).toEqual({
      lastHour: { correct: 1, total: 4 }, last24Hours: { correct: 1, total: 4 },
      recent20: { correct: 1, total: 4 }, recent100: { correct: 1, total: 4 }
    });
  });

  it("includes time boundaries and more than 100 answers in time windows", async () => {
    const now = Date.parse("2026-10-25T12:00:00Z");
    const base = await repository.beginEncounter(makeQuestion(), "fresh");
    const row = (id: string, age: number, correct = true): Encounter => ({
      ...base, id, startedAt: new Date(now - age).toISOString(), firstAttemptCorrect: correct
    });
    await database.encounters.clear();
    await database.encounters.bulkPut([
      ...Array.from({ length: 101 }, (_, i) => row(`recent-${i}`, 1000)),
      row("hour-boundary", 3_600_000, false),
      row("outside-hour", 3_600_001),
      row("day-boundary", 86_400_000, false),
      row("outside-day", 86_400_001),
      row("future", -1000),
      { ...row("review", 1000), mode: "review" },
      { ...row("unanswered", 1000), firstAttemptCorrect: undefined },
      { ...row("reveal", 1000), revealedAnswer: true }
    ]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const rates = await repository.getCorrectRates();
      expect(rates.lastHour).toEqual({ correct: 101, total: 103 });
      expect(rates.last24Hours).toEqual({ correct: 102, total: 105 });
      expect(rates.recent100.total).toBe(100);
    } finally {
      clock.mockRestore();
    }
  });

  it("persists queue order and removes completed queue items", async () => {
    const first = makeQuestion();
    const second = makeQuestion({ topicId: "respi.pe", vignetteSignature: "pulmonary-embolism-case" });
    await repository.enqueue(first);
    await repository.enqueue(second);
    expect((await repository.getFreshQuestions()).map((item) => item.id)).toEqual([first.id, second.id]);
    await repository.removeFromQueue(first.id);
    expect((await repository.getFreshQuestions()).map((item) => item.id)).toEqual([second.id]);
  });

  it("preserves persisted question options after an encounter has started", async () => {
    const question = makeQuestion();
    await repository.enqueue(question);
    await repository.beginEncounter(question, "fresh");
    const loaded = (await repository.getFreshQuestions())[0];
    expect(loaded.options).toEqual(question.options);
    expect(loaded.correctOptionId).toBe(question.correctOptionId);
    expect(loaded.optionOrderVersion).toBe(1);
  });

  it("records repeated guesses as one encounter", async () => {
    const question = makeQuestion();
    await repository.enqueue(question);
    const encounter = await repository.beginEncounter(question, "fresh");
    const wrong = await repository.recordSelection(encounter.id, "B", false);
    const duplicate = await repository.recordSelection(encounter.id, "B", false);
    const correct = await repository.recordSelection(encounter.id, "A", true);
    expect(wrong.firstAttemptCorrect).toBe(false);
    expect(duplicate.selectedOptionIds).toEqual(["B"]);
    expect(correct.selectedOptionIds).toEqual(["B", "A"]);
    expect(await database.encounters.count()).toBe(1);
  });

  it("restores a completed fresh encounter while its question remains queued", async () => {
    const question = makeQuestion();
    await repository.enqueue(question);
    const encounter = await repository.beginEncounter(question, "fresh");
    const completed = await repository.recordSelection(encounter.id, "A", true);
    expect(await repository.beginEncounter(question, "fresh")).toEqual(completed);

    await repository.removeFromQueue(question.id);
    expect((await repository.beginEncounter(question, "fresh")).id).not.toBe(encounter.id);
  });

  it("persists follow-up messages on an encounter", async () => {
    const encounter = await repository.beginEncounter(makeQuestion(), "fresh");
    const messages = [
      { role: "user" as const, text: "Why?" },
      { role: "assistant" as const, text: "Because of the ECG findings." }
    ];
    const updated = await repository.setFollowUpMessages(encounter.id, messages);
    expect(updated.followUpMessages).toEqual(messages);
    expect((await database.encounters.get(encounter.id))?.followUpMessages).toEqual(messages);
  });

  it("prioritizes a missed question in review mode", async () => {
    const correctQuestion = makeQuestion();
    const missedQuestion = makeQuestion({ topicId: "respi.pe", vignetteSignature: "pulmonary-embolism-review" });
    await repository.enqueue(correctQuestion);
    await repository.enqueue(missedQuestion);
    const correctEncounter = await repository.beginEncounter(correctQuestion, "fresh");
    await repository.recordSelection(correctEncounter.id, "A", true);
    const missedEncounter = await repository.beginEncounter(missedQuestion, "fresh");
    await repository.recordSelection(missedEncounter.id, "B", false);
    await repository.revealAnswer(missedEncounter.id);
    expect((await repository.getReviewQuestion())?.id).toBe(missedQuestion.id);
  });

  it("counts queued and presented questions once across reloads, excluding reviews and failed generations", async () => {
    const first = makeQuestion({ generatedAt: "2026-10-16T10:00:00Z" });
    const second = makeQuestion({ generatedAt: "2026-10-16T10:00:01Z" });
    await repository.enqueue(first);
    await repository.enqueue(second);
    const encounter = await repository.beginEncounter(first, "fresh");
    expect(encounter.blueprint).toEqual(first.blueprint);
    await repository.recordSelection(encounter.id, "B", false);
    await repository.recordSelection(encounter.id, "C", false);
    await repository.recordSelection(encounter.id, "A", true);
    await repository.removeFromQueue(first.id);
    const review = await repository.beginEncounter(first, "review");
    await repository.recordSelection(review.id, "A", true);
    await repository.logGeneration({ topicId: second.topicId, model: second.model, outcome: "error", code: "TIMEOUT" });
    const reloaded = new LocalStudyRepository(database);
    const context = await reloaded.getSamplingContext();
    expect(context.questions.map((q) => q.id)).toEqual([first.id, second.id]);
    expect(context.objectiveStats["14"]).toMatchObject({ attempts: 2, errors: 1, recentCount: 2 });
    expect(await reloaded.getFreshCount()).toBe(1);
    expect((await database.encounters.get(encounter.id))?.blueprint).toEqual(first.blueprint);
    expect((await reloaded.getRecentGeneratedQuestions()).map((q) => q.id)).toEqual([second.id, first.id]);
  });

  it("loads the newest successful generation QC report and ignores later failures", async () => {
    const warning: QuestionQualityWarning = {
      requestId: "request-id", stage: "refinement", category: "quality", code: "BLUEPRINT_MISMATCH",
      issues: [{ path: [], code: "BLUEPRINT_MISMATCH", message: "The stem must directly test risk_stratification." }],
      issueCount: 1, truncated: false
    };
    await database.generationEvents.bulkPut([
      { id: "success-with-warning", timestamp: "2026-11-10T16:00:00.000Z", topicId: "mcc.14", model: "gemini-3.5-flash-lite", outcome: "success", qualityWarnings: [warning] },
      { id: "newer-success-clean", timestamp: "2026-11-10T16:01:00.000Z", topicId: "mcc.21-1", model: "gemini-3.5-flash-lite", outcome: "success", qualityWarnings: [] },
      { id: "latest-failure", timestamp: "2026-11-10T16:02:00.000Z", topicId: "mcc.22-1", model: "gemini-3.5-flash-lite", outcome: "error", code: "TIMEOUT" }
    ]);
    expect(await new LocalStudyRepository(database).getLatestSuccessfulGenerationQcReport()).toEqual({
      timestamp: "2026-11-10T16:01:00.000Z", topicId: "mcc.21-1", qualityWarnings: []
    });
  });

  it("retains only the last 200 generated questions for coverage", async () => {
    const questions = Array.from({ length: 205 }, (_, i) => makeQuestion({ generatedAt: new Date(Date.parse("2026-10-16T00:00:00Z") + i * 1000).toISOString() }));
    await database.questions.bulkPut(questions);
    const context = await repository.getSamplingContext();
    expect(context.questions).toHaveLength(200);
    expect(context.questions[0].id).toBe(questions[5].id);
    expect(context.questions[199].id).toBe(questions[204].id);
  });

  it("keeps an offline review available when it is the only completed question", async () => {
    const question = makeQuestion();
    await repository.enqueue(question);
    const encounter = await repository.beginEncounter(question, "fresh");
    await repository.revealAnswer(encounter.id);
    await repository.removeFromQueue(question.id);
    expect((await repository.getReviewQuestion(question.id))?.id).toBe(question.id);
    expect((await repository.getSamplingContext()).objectiveStats["14"]).toMatchObject({ attempts: 1, errors: 1 });
  });

  it("leaves obsolete stored rows untouched and excludes them from active study", async () => {
    const obsolete = { ...makeQuestion(), schemaVersion: 1 };
    // Represents records already present in IndexedDB before this format change.
    await database.table("questions").put(obsolete);
    await database.queueItems.add({ id: crypto.randomUUID(), questionId: obsolete.id, topicId: obsolete.topicId, createdAt: new Date().toISOString() });
    expect(await repository.getFreshCount()).toBe(0);
    expect((await repository.getSamplingContext()).questions).toHaveLength(0);
    expect(await database.table("questions").get(obsolete.id)).toMatchObject({ schemaVersion: 1 });
  });
});
