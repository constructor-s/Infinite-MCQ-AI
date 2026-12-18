import { DEFAULT_GEMINI_DRAFT_MODEL } from "../../lib/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetch as handler } from "../../../api/models.js";

const originalKey = process.env.GEMINI_API_KEY;
const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@google/genai", async (importOriginal) => ({
  ...await importOriginal<typeof import("@google/genai")>(),
  GoogleGenAI: class { models = { list }; }
}));

afterEach(() => {
  list.mockReset();
  if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalKey;
});

describe("GET /api/models", () => {
  it("rejects unsupported methods", async () => {
    const response = await handler(new Request("http://localhost/api/models", { method: "POST" }));
    expect(response.status).toBe(405);
  });

  it("returns an actionable error when the server key is missing", async () => {
    delete process.env.GEMINI_API_KEY;
    const response = await handler(new Request("http://localhost/api/models"));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "MISSING_API_KEY" } });
  });

  it.each([true, false])("lists both tiers when Helium availability is %s", async (available) => {
    process.env.GEMINI_API_KEY = "test-key";
    list.mockResolvedValue([
      { name: "models/gemini-3.5-flash-lite" },
      { name: "models/gemini-3.8-flash" },
      ...(available ? [{ name: `models/${DEFAULT_GEMINI_DRAFT_MODEL}` }] : [])
    ]);
    const response = await handler(new Request("http://localhost/api/models"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      models: [expect.objectContaining({ id: DEFAULT_GEMINI_DRAFT_MODEL, tier: "draft", available }),
        expect.objectContaining({ id: "gemini-3.5-flash-lite", tier: "support", available: true })]
    });
  });
});
