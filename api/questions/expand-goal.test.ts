import { afterEach, describe, expect, it, vi } from "vitest";
import { fetch as expandGoal } from "./expand-goal";

const { generateContent } = vi.hoisted(() => ({ generateContent: vi.fn() }));
vi.mock("@google/genai", async () => ({
  ...await vi.importActual("@google/genai"),
  GoogleGenAI: class { models = { generateContent }; }
}));
afterEach(() => { vi.unstubAllEnvs(); generateContent.mockReset(); });

function request(body: unknown) {
  return new Request("http://localhost/api/questions/expand-goal", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" }
  });
}

describe("goal expansion", () => {
  it("expands once using Flash-Lite with LOW thinking for a legacy request", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    generateContent.mockResolvedValue({ text: JSON.stringify({ objective: "Compare causes and initial treatment of hyponatremia." }) });
    const response = await expandGoal(request({ goal: " Hyponatremia ", model: "gemini-4-hydrogen" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ objective: "Compare causes and initial treatment of hyponatremia." });
    expect(generateContent).toHaveBeenCalledOnce();
    expect(generateContent.mock.calls[0][0]).toMatchObject({
      model: "gemini-3.5-flash-lite", contents: JSON.stringify({ goal: "Hyponatremia" }),
      config: { thinkingConfig: { thinkingLevel: "LOW" } }
    });
  });

  it.each(["", "   ", "x".repeat(2001)])("rejects invalid input without calling the model", async (goal) => {
    expect((await expandGoal(request({ goal, model: "gemini-4-hydrogen" }))).status).toBe(400);
    expect(generateContent).not.toHaveBeenCalled();
  });

  it("handles missing configuration, provider errors, and invalid expansion output", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const body = { goal: "ECG interpretation", model: "gemini-4-hydrogen" };
    expect((await expandGoal(request(body))).status).toBe(503);
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    generateContent.mockRejectedValueOnce(new Error("PRIVATE_PROVIDER_ERROR"));
    const failed = await expandGoal(request(body));
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("PRIVATE_PROVIDER_ERROR");
    generateContent.mockResolvedValueOnce({ text: JSON.stringify({ objective: "" }) });
    expect((await expandGoal(request(body))).ok).toBe(false);
    expect((await expandGoal(new Request("http://localhost", { method: "GET" }))).status).toBe(405);
  });
});
