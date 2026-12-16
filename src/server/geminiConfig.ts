import { createHash } from "node:crypto";
import { ThinkingLevel } from "@google/genai";
import { DEFAULT_GEMINI_DRAFT_MODEL, DEFAULT_GEMINI_SUPPORT_MODEL, type ModelTier } from "../lib/contracts.js";

export const GEMINI_THINKING_LEVEL = ThinkingLevel.LOW;

export function geminiModel(tier: ModelTier, env: Record<string, string | undefined> = process.env): string {
  return tier === "draft" ? env.GEMINI_DRAFT_MODEL?.trim() || DEFAULT_GEMINI_DRAFT_MODEL
    : env.GEMINI_SUPPORT_MODEL?.trim() || DEFAULT_GEMINI_SUPPORT_MODEL;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

export function geminiFailure(error: unknown) {
  const value = record(error);
  const response = record(value.response);
  const rawMessage = typeof value.message === "string" ? value.message : typeof error === "string" ? error : undefined;
  // The installed SDK puts the provider's JSON error body in ApiError.message.
  let body = record(value.error);
  if (rawMessage?.startsWith("{")) {
    try { body = record(record(JSON.parse(rawMessage)).error); } catch { /* Use the available error fields. */ }
  }
  const rawStatus = value.status ?? value.statusCode ?? response.status ?? body.code;
  const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : undefined;
  const message = rawMessage ?? (typeof body.message === "string" ? body.message : "Provider request failed");
  const description = [body.message, body.status, message].filter((part): part is string => typeof part === "string").join(" ");
  const headers = value.headers ?? response.headers;
  const header = headers instanceof Headers ? headers.get("Retry-After") : record(headers)["retry-after"] ?? record(headers)["Retry-After"];
  const headerDelay = typeof header === "string" && header.trim() ? (/^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now()) : NaN;
  const retryDelays = [headerDelay];
  const details = body.details ?? value.details;
  if (Array.isArray(details)) {
    for (const item of details) {
      const detail = record(item);
      if (detail["@type"] !== "type.googleapis.com/google.rpc.RetryInfo" || typeof detail.retryDelay !== "string") continue;
      if (/^\d+(?:\.\d{1,9})?s$/.test(detail.retryDelay)) retryDelays.push(Number(detail.retryDelay.slice(0, -1)) * 1000);
    }
  }
  const retryAfterMs = Math.max(0, ...retryDelays.filter((delay) => Number.isFinite(delay) && delay < Number.MAX_SAFE_INTEGER - Date.now()));
  return { status, message, description, retryAfterMs: retryAfterMs || undefined,
    quotaOrRateLimit: status === 429 || /429|resource_exhausted|quota|rate.?limit/i.test(description) };
}

const searchUnavailable = new Set<string>();

export async function withOptionalGoogleSearch<T>(apiKey: string, model: string, call: (useSearch: boolean) => Promise<T>,
  signal?: AbortSignal, env: Record<string, string | undefined> = process.env): Promise<T> {
  const scope = createHash("sha256").update(apiKey).update("\0").update(model).digest("hex");
  if (env.GEMINI_ENABLE_GOOGLE_SEARCH?.trim().toLowerCase() === "false" || searchUnavailable.has(scope)) return call(false);
  try {
    return await call(true);
  } catch (error) {
    const { status, description } = geminiFailure(error);
    if (signal?.aborted || ![400, 403, 412].includes(status ?? 0)
      || !/google[ _-]?search|search grounding|grounding with (?:google )?search/i.test(description)
      || !/not (?:supported|available|enabled|allowed|permitted)|does not support|unsupported|requires? (?:an? )?(?:paid|billing)|free tier|billing (?:is )?required/i.test(description)) throw error;
    searchUnavailable.add(scope);
    return call(false);
  }
}

export function clinicalTools(useSearch: boolean) {
  return useSearch ? [{ googleSearch: {} }, { codeExecution: {} }] : [{ codeExecution: {} }];
}
