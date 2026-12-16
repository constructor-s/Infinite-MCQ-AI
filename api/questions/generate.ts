import { z, ZodError } from "zod";
import { advanceQuestionGeneration, generateQuestion, GenerationError } from "../../src/server/questionGeneration.js";
import { continuationSchema, generateQuestionRequestSchema, type ClinicalQuestion, type QuestionQualityWarning } from "../../src/lib/contracts.js";
import { openContinuation, sealContinuation } from "../../src/server/questionContinuation.js";
import { geminiModel } from "../../src/server/geminiConfig.js";

const stagedRequestSchema = z.union([
  z.object({ mode: z.literal("staged"), continuation: continuationSchema }),
  generateQuestionRequestSchema.extend({ mode: z.literal("staged"), generationId: z.uuid() })
]);

export function generationErrorResponse(error: GenerationError, model?: string): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (error.retryAfterMs !== undefined) headers.set("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
  if (model) headers.set("X-IWorld-Model", model);
  return Response.json({ error: { code: error.code, message: error.message,
    ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}) } }, { status: error.status, headers });
}

export function generationSuccessResponse(question: ClinicalQuestion, qualityWarnings: QuestionQualityWarning[] = [], model?: string): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (model) headers.set("X-IWorld-Model", model);
  return Response.json({ ...question, qualityWarnings }, { headers });
}

export async function fetch(request: Request): Promise<Response> {
  const startedAt = Date.now();
  console.info("[question-generation] request started");
  if (request.method !== "POST") {
    console.warn(`[question-generation] request rejected code=METHOD_NOT_ALLOWED durationMs=${Date.now() - startedAt}`);
    return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" } }, { status: 405 });
  }
  let stageModel: string | undefined;
  try {
    const body = await request.json();
    const qualityWarnings: QuestionQualityWarning[] = [];
    const options = {
      signal: request.signal,
      onQualityWarning: (warning: QuestionQualityWarning) => qualityWarnings.push(warning)
    };
    if (body?.mode === "staged") {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) throw new GenerationError("MISSING_API_KEY", "GEMINI_API_KEY is not configured", 503);
      const payload = stagedRequestSchema.parse(body);
      const state = "continuation" in payload ? openContinuation(payload.continuation, apiKey)
        : { generationId: payload.generationId, input: generateQuestionRequestSchema.parse(payload), checkpoint: undefined };
      stageModel = geminiModel(state.checkpoint ? "support" : "draft");
      const result = await advanceQuestionGeneration(state.input, apiKey, options, state.generationId, state.checkpoint);
      if ("stage" in result) {
        const continuation = sealContinuation({ ...state, checkpoint: result }, apiKey);
        return Response.json({ generationId: state.generationId, continuation, nextStage: result.stage, model: geminiModel("support") }, {
          status: 202, headers: { "Cache-Control": "no-store", "X-IWorld-Model": stageModel }
        });
      }
      return generationSuccessResponse(result, qualityWarnings, stageModel);
    }
    const question = await generateQuestion(body, undefined, options);
    console.info(`[question-generation] request completed status=200 durationMs=${Date.now() - startedAt}`);
    return generationSuccessResponse(question, qualityWarnings);
  } catch (error) {
    if (error instanceof ZodError) {
      console.warn(`[question-generation] request failed code=INVALID_REQUEST durationMs=${Date.now() - startedAt}`);
      return Response.json({ error: { code: "INVALID_REQUEST", message: "Invalid generation request" } }, { status: 400 });
    }
    if (error instanceof GenerationError) {
      console.warn(`[question-generation] request failed code=${error.code} durationMs=${Date.now() - startedAt}`);
      return generationErrorResponse(error, stageModel);
    }
    console.error(`[question-generation] request failed code=INTERNAL_ERROR durationMs=${Date.now() - startedAt}`);
    return Response.json({ error: { code: "INTERNAL_ERROR", message: "Unable to generate a question" } }, { status: 500 });
  }
}
