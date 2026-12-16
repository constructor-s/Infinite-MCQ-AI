import { clinicalQuestionSchema, DEFAULT_GEMINI_DRAFT_MODEL, DEFAULT_GEMINI_SUPPORT_MODEL, generationCheckpointSchema, questionQualityWarningSchema,
  type ClinicalQuestion, type GenerationStage, type ModelOption, type ModelTier, type QuestionGenerationDiagnostic, type QuestionQualityWarning } from "../lib/contracts";
import { selectBlueprint } from "../lib/blueprintSampler";
import { blueprint, PROMPT_VERSION, sameBlueprint } from "../lib/blueprint";
import { curriculumVersion, crosswalkVersion } from "../data/curriculum";
import { studyRepository, type LocalStudyRepository } from "../db/repository";
import { focusCombinations, sameStudyFocus, type StudyFocus } from "../lib/studyFocus";

export const QUEUE_TARGET = 3;

export type QueueProgress = { ready: number; target: number; generating: boolean; focus?: StudyFocus; generationSucceeded?: boolean; qualityWarnings?: QuestionQualityWarning[] };

type ModelsResponse = { models: ModelOption[]; availabilityUnverified?: boolean };
type GenerationRetry = { stage: GenerationStage; retryAt: number };
export type GenerationRetryOverride = GenerationRetry & { focus: StudyFocus };

export class ApiError extends Error {
  constructor(public code: string, message: string, public status: number, public diagnostic?: QuestionGenerationDiagnostic,
    public retry?: GenerationRetry) {
    super(message);
  }
}

export function formatApiError(error: ApiError): string {
  const diagnostic = error.diagnostic;
  const issues = diagnostic?.issues.map((issue) => {
    const path = issue.path.length ? `${issue.path.join(".")}: ` : "";
    return `${path}${issue.message}`;
  }).join("; ");
  const message = error.message && error.message !== error.code ? error.message : undefined;
  const detail = issues ? `${diagnostic!.stage}/${diagnostic!.category}: ${issues}` : undefined;
  const summary = [message, detail].filter(Boolean).join(" — ") || `Request failed${error.status ? ` (HTTP ${error.status})` : ""}`;
  const status = error.status > 0 && !summary.includes(`HTTP ${error.status}`) ? ` (HTTP ${error.status})` : "";
  return `${summary}${status}`;
}

const stageLabels: Record<GenerationStage, string> = {
  candidate: "Draft generation", clinical: "Clinical review", refinement: "Final refinement"
};

export function formatGenerationRetry(retry: GenerationRetry): string {
  const time = new Date(retry.retryAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
  return `${stageLabels[retry.stage]} paused. Retrying at ${time}.`;
}

type Cooldown = { code: string; message: string; status: number; diagnostic?: QuestionGenerationDiagnostic;
  quota: boolean; failures: number; retryAt: number };

const transientDelays = [5_000, 15_000, 30_000, 60_000, 300_000];
const quotaDelays = [60_000, 300_000, 900_000, 1_800_000, 3_600_000];

function modelSetting(tier: ModelTier) { return `generationModel/${tier}`; }
function cooldownSetting(model: string) { return `generationCooldown/${model}`; }

function cooldownError(cooldown: Cooldown, stage: GenerationStage): ApiError {
  return new ApiError(cooldown.code, cooldown.message, cooldown.status, cooldown.diagnostic, { stage, retryAt: cooldown.retryAt });
}

function retryAfterMs(header: string | null) {
  if (!header) return 0;
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay <= 8.64e15 - Date.now() ? Math.max(0, delay) : 0;
}

function isOnline() { return navigator.onLine !== false; }

// Leave time for the platform's response, including the body, after a server timeout.
async function fetchGeneration(body: unknown): Promise<{ response: Response; body: unknown }> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 305_000);
  try {
    const response = await fetch("/api/questions/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    let result: unknown;
    try { result = await response.json(); }
    catch (error) { if (controller.signal.aborted || response.ok) throw error; }
    return { response, body: result };
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function fetchModels(): Promise<ModelsResponse> {
  const response = await fetch("/api/models", { headers: { Accept: "application/json" } });
  const body = await response.json();
  if (!response.ok) throw new ApiError(body.error?.code ?? "MODEL_LIST_FAILED", body.error?.message ?? "Could not load models", response.status);
  return body as ModelsResponse;
}

export class QuestionQueueService {
  private filling: Promise<void> | null = null;
  private refillRequested = false;

  constructor(private repository: LocalStudyRepository = studyRepository) {}

  fill(onProgress?: (progress: QueueProgress) => void, retryOverride?: GenerationRetryOverride): Promise<void> {
    this.refillRequested = true;
    if (this.filling) return this.filling;
    this.filling = this.withBrowserLock(async () => {
      do {
        this.refillRequested = false;
        await this.fillUnlocked(onProgress, retryOverride);
        retryOverride = undefined;
      } while (this.refillRequested);
    }).finally(() => {
      this.filling = null;
    });
    return this.filling;
  }

  private async withBrowserLock(task: () => Promise<void>): Promise<void> {
    if ("locks" in navigator && navigator.locks) {
      await navigator.locks.request("iworld-question-generation", task);
      return;
    }
    await task();
  }

  private async fillUnlocked(onProgress?: (progress: QueueProgress) => void, retryOverride?: GenerationRetryOverride): Promise<void> {
    let generatedForFocus: StudyFocus | undefined;
    let generatedQualityWarnings: QuestionQualityWarning[] | undefined;
    while (isOnline()) {
      const focus = await this.repository.getStudyFocus();
      const ready = await this.repository.getFreshCount(focus);
      onProgress?.({ ready, target: QUEUE_TARGET, generating: ready < QUEUE_TARGET, focus,
        ...(generatedForFocus !== undefined && sameStudyFocus(generatedForFocus, focus)
          ? { generationSucceeded: true, qualityWarnings: generatedQualityWarnings ?? [] } : {}) });
      generatedForFocus = undefined;
      generatedQualityWarnings = undefined;
      if (ready >= QUEUE_TARGET) {
        if (sameStudyFocus(focus, await this.repository.getStudyFocus())) return;
        continue;
      }
      let pending = await this.repository.getPendingGeneration(focus);
      const stage = pending?.checkpoint?.nextStage ?? "candidate";
      const tier: ModelTier = stage === "candidate" ? "draft" : "support";
      const defaultModel = tier === "draft" ? DEFAULT_GEMINI_DRAFT_MODEL : DEFAULT_GEMINI_SUPPORT_MODEL;
      let model = await this.repository.getSetting(modelSetting(tier), pending?.checkpoint?.model ?? defaultModel);
      let previousCooldown = await this.repository.getSetting<Cooldown | null>(cooldownSetting(model), null);
      if (!sameStudyFocus(focus, await this.repository.getStudyFocus())) continue;
      if (previousCooldown && previousCooldown.retryAt > Date.now()) {
        // A newer cooldown can mean another tab already retried this pause.
        const bypass = retryOverride?.retryAt === previousCooldown.retryAt && retryOverride.stage === stage
          && sameStudyFocus(retryOverride.focus, focus);
        if (!bypass) throw cooldownError(previousCooldown, stage);
      }
      if (!pending) {
        const recentQuestions = await this.repository.getRecentGeneratedQuestions(5);
        const context = await this.repository.getSamplingContext(focus);
        if (!sameStudyFocus(focus, await this.repository.getStudyFocus())) continue;
        const selection = focus?.discipline === "custom"
          ? { topicId: `custom:${focus.goalId}`, enablingObjectiveId: "",
            blueprint: { discipline: "custom" as const, physicianActivity: "" as const, careDimension: "" as const,
              cognitiveTask: "" as const, mccObjectiveIds: [] } }
          : selectBlueprint(context, Math.random, Date.now(), focusCombinations(focus));
        pending = await this.repository.beginGeneration(focus, {
          ...selection,
          ...(focus?.discipline === "custom" ? { customGoal: focus } : {}),
          avoidSignatures: recentQuestions.map((question) => question.vignetteSignature).slice(0, 5)
        });
        // Another tab may have already advanced this question.
        if (pending.checkpoint) continue;
      }
      if (!isOnline() || !sameStudyFocus(focus, await this.repository.getStudyFocus())) continue;
      retryOverride = undefined;

      const input = pending.input;
      const metadata = { blueprint: input.blueprint, blueprintVersion: blueprint.version, curriculumVersion, crosswalkVersion, promptVersion: PROMPT_VERSION, enablingObjectiveId: input.enablingObjectiveId,
        ...(focus ? { generationFocus: focus } : {}) };
      let providerDelay = 0;
      try {
        const result = await fetchGeneration(pending.checkpoint
          ? { mode: "staged", continuation: pending.checkpoint.continuation }
          : { ...input, mode: "staged", generationId: pending.generationId });
        const { response } = result;
        const body = result.body as { error?: { code?: string; message?: string; diagnostic?: QuestionGenerationDiagnostic };
          qualityWarnings?: unknown } | null;
        const actualModel = response.headers.get("X-IWorld-Model");
        if (actualModel && actualModel !== model) {
          await this.repository.setSetting(modelSetting(tier), actualModel);
          model = actualModel;
          previousCooldown = await this.repository.getSetting<Cooldown | null>(cooldownSetting(model), null);
        }
        providerDelay = retryAfterMs(response.headers.get("Retry-After"));
        if (!response.ok) {
          if (response.status === 409 && body?.error?.code === "INVALID_CONTINUATION" && pending.checkpoint) {
            await this.repository.updatePendingGeneration(focus, pending);
            continue;
          }
          throw new ApiError(body?.error?.code ?? "GENERATION_FAILED", body?.error?.message ?? "Generation failed", response.status, body?.error?.diagnostic);
        }
        if (response.status === 202) {
          const saved = generationCheckpointSchema.parse(body);
          const expectedStage = stage === "candidate" ? "clinical" : stage === "clinical" ? "refinement" : undefined;
          if (saved.generationId !== pending.generationId || saved.nextStage !== expectedStage) throw new ApiError("INVALID_STAGE", "Unexpected generation stage", 502);
          await this.repository.updatePendingGeneration(focus, pending, saved);
          if (tier === "draft") await this.repository.setSetting(modelSetting("support"), saved.model);
          if (previousCooldown) await this.repository.setSetting(cooldownSetting(model), null);
          continue;
        }
        if (pending.checkpoint && stage !== "refinement") throw new ApiError("INVALID_STAGE", "Unexpected completed question", 502);
        const warningsResult = questionQualityWarningSchema.array().safeParse(body?.qualityWarnings ?? []);
        const qualityWarnings: QuestionQualityWarning[] = warningsResult.success ? warningsResult.data : [];
        const question: ClinicalQuestion = clinicalQuestionSchema.parse({ ...body, generationFocus: focus ?? undefined });
        if (pending.checkpoint && pending.generationId !== question.id) throw new ApiError("INVALID_STAGE", "Unexpected generation ID", 502);
        const assignmentWarnings: QuestionQualityWarning[] = [];
        if (question.topicId !== input.topicId) assignmentWarnings.push({
          stage: "refinement", category: "quality", code: "TOPIC_MISMATCH",
          issues: [{ path: ["topicId"], code: "TOPIC_MISMATCH", message: `Generated topic ${question.topicId} differs from selected topic ${input.topicId}.` }],
          issueCount: 1, truncated: false
        });
        if (!sameBlueprint(question.blueprint, input.blueprint)) assignmentWarnings.push({
          stage: "refinement", category: "quality", code: "BLUEPRINT_MISMATCH",
          issues: [{ path: ["blueprint"], code: "BLUEPRINT_MISMATCH", message: "Generated blueprint differs from the selected blueprint." }],
          issueCount: 1, truncated: false
        });
        const allQualityWarnings = [...qualityWarnings, ...assignmentWarnings];
        const saved = await this.repository.completeGeneration(focus, pending, question, {
          topicId: input.topicId, model: question.model, outcome: "success", qualityWarnings: allQualityWarnings, ...metadata
        });
        if (previousCooldown) await this.repository.setSetting(cooldownSetting(model), null);
        if (!saved) continue;
        // The next existing progress update reports this success before another
        // request begins, without changing queue reads or refill behavior.
        generatedForFocus = focus;
        generatedQualityWarnings = allQualityWarnings;
      } catch (error) {
        const timedOut = error instanceof DOMException && error.name === "AbortError";
        const failure = error instanceof ApiError ? error : new ApiError(timedOut ? "TIMEOUT" : "NETWORK_ERROR",
          error instanceof Error && error.message ? error.message : timedOut ? "Generation timed out" : "Network request failed", timedOut ? 408 : 0);
        const quota = failure.status === 429 || failure.code === "QUOTA_EXHAUSTED";
        const retryable = quota || failure.status === 408 || failure.status === 0 || (failure.status >= 500 && failure.code !== "MISSING_API_KEY");
        let retryError = failure;
        if (retryable && isOnline()) {
          const failures = previousCooldown?.quota === quota ? previousCooldown.failures + 1 : 1;
          const delays = quota ? quotaDelays : transientDelays;
          const baseDelay = Math.max(providerDelay, delays[Math.min(failures - 1, delays.length - 1)]);
          const retryAt = Math.min(8.64e15, Date.now() + baseDelay * (1 + Math.random() * 0.2));
          const cooldown = { code: failure.code, status: failure.status, message: failure.message,
            diagnostic: failure.diagnostic, quota, failures, retryAt };
          await this.repository.setSetting(cooldownSetting(model), cooldown);
          retryError = cooldownError(cooldown, stage);
        }
        try {
          await this.repository.logGeneration({ topicId: input.topicId, model, outcome: "error", code: failure.code, ...metadata });
        } catch {
          // Preserve the generation error if diagnostic persistence is unavailable.
        }
        // A failure in an old scope must not pause the newly selected focus.
        if (sameStudyFocus(focus, await this.repository.getStudyFocus())) throw retryError;
      }
    }
  }
}

export const questionQueue = new QuestionQueueService();
