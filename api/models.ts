import { GoogleGenAI } from "@google/genai";
import { DEFAULT_GEMINI_DRAFT_MODEL, DEFAULT_GEMINI_SUPPORT_MODEL, type ModelOption } from "../src/lib/contracts.js";
import { geminiModel } from "../src/server/geminiConfig.js";

export async function fetch(request: Request): Promise<Response> {
  if (request.method !== "GET") {
    return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Use GET" } }, { status: 405 });
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return Response.json({ error: { code: "MISSING_API_KEY", message: "GEMINI_API_KEY is not configured" } }, { status: 503 });
  }
  const draft = geminiModel("draft");
  const support = geminiModel("support");
  const options: Omit<ModelOption, "available">[] = [
    { tier: "draft", id: draft, label: draft === DEFAULT_GEMINI_DRAFT_MODEL ? "Gemini 4 Hydrogen" : draft, description: "Initial drafts" },
    { tier: "support", id: support, label: support === DEFAULT_GEMINI_SUPPORT_MODEL ? "Gemini 3.5 Flash-Lite" : support,
      description: "Review, refinement, follow-ups, and custom goals" }
  ];
  try {
    const ai = new GoogleGenAI({ apiKey });
    const pager = await ai.models.list({ config: { pageSize: 100 } });
    const availableIds = new Set<string>();
    for await (const model of pager) {
      if (model.name) availableIds.add(model.name.replace(/^models\//, ""));
    }
    return Response.json({
      models: options.map((model) => ({ ...model, available: availableIds.has(model.id) }))
    }, { headers: { "Cache-Control": "private, max-age=300" } });
  } catch {
    return Response.json({
      models: options.map((model) => ({ ...model, available: true })),
      availabilityUnverified: true
    });
  }
}
