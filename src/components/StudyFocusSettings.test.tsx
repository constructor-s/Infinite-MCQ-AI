import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { studyRepository } from "../db/repository";
import { StudyFocusSettings } from "./StudyFocusSettings";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("StudyFocusSettings", () => {
  it("expands a new custom goal once and reuses it after switching disciplines", async () => {
    vi.spyOn(studyRepository, "getSetting").mockImplementation(async (key, fallback) => key === "selectedModel" ? "gemini-3.8-flash" as typeof fallback : fallback);
    vi.spyOn(studyRepository, "setSetting").mockResolvedValue();
    const request = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ objective: "Compare hyponatremia causes." })));
    vi.stubGlobal("fetch", request);
    const onApply = vi.fn(async (_focus: import("../lib/studyFocus").StudyFocus) => undefined);
    const { rerender } = render(<StudyFocusSettings focus={null} onApply={onApply} />);
    fireEvent.change(screen.getByLabelText("Practice"), { target: { value: "focused" } });
    fireEvent.change(screen.getByLabelText("Discipline"), { target: { value: "custom" } });
    expect(screen.queryByLabelText("MCC topic")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply practice" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Custom goal"), { target: { value: " Hyponatremia " } });
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    await waitFor(() => expect(onApply).toHaveBeenCalledOnce());
    const focus = onApply.mock.calls[0][0];
    expect(focus).toMatchObject({ discipline: "custom", originalGoal: "Hyponatremia", objective: "Compare hyponatremia causes." });
    expect(JSON.parse(request.mock.calls[0][1].body as string)).toEqual({ goal: "Hyponatremia", model: "gemini-3.8-flash" });
    rerender(<StudyFocusSettings focus={focus} onApply={onApply} />);
    fireEvent.change(screen.getByLabelText("Discipline"), { target: { value: "medicine" } });
    fireEvent.change(screen.getByLabelText("Discipline"), { target: { value: "custom" } });
    expect(request).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText("Practice"), { target: { value: "mixed" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    await waitFor(() => expect(onApply).toHaveBeenLastCalledWith(null, false));
    rerender(<StudyFocusSettings focus={null} onApply={onApply} />);
    fireEvent.change(screen.getByLabelText("Practice"), { target: { value: "focused" } });
    fireEvent.change(screen.getByLabelText("Discipline"), { target: { value: "custom" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    await waitFor(() => expect(onApply).toHaveBeenLastCalledWith(focus, false));
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps the existing focus active when custom expansion fails", async () => {
    vi.spyOn(studyRepository, "getSetting").mockImplementation(async (_key, fallback) => fallback);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    const onApply = vi.fn();
    render(<StudyFocusSettings focus={{ discipline: "medicine" }} onApply={onApply} />);
    fireEvent.change(screen.getByLabelText("Discipline"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("Custom goal"), { target: { value: "ECG interpretation" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not expand");
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Custom goal")).toHaveValue("ECG interpretation");
    expect(screen.getByRole("button", { name: "Apply practice" })).toBeEnabled();
  });

  it("searches eligible topics, applies explicitly, and resets the topic on discipline changes", async () => {
    const onApply = vi.fn(async () => undefined);
    render(<StudyFocusSettings focus={null} onApply={onApply} />);
    expect(screen.getByLabelText("Practice")).toHaveValue("mixed");
    expect(screen.getByRole("button", { name: "Apply practice" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Practice"), { target: { value: "focused" } });
    fireEvent.change(screen.getByLabelText("Search MCC topics"), { target: { value: "CHEST PAIN" } });
    const topics = screen.getByLabelText("MCC topic");
    expect(within(topics).getAllByRole("option").map((option) => option.textContent)).toEqual(["All topics", "Chest pain"]);
    fireEvent.change(topics, { target: { value: "14" } });
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    await waitFor(() => expect(onApply).toHaveBeenCalledExactlyOnceWith({ discipline: "medicine", objectiveId: "14" }, false));
    expect(await screen.findByText(/Practice saved/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Discipline"), { target: { value: "pediatrics" } });
    expect(topics).toHaveValue("");
    expect(screen.getByLabelText("Search MCC topics")).toHaveValue("");
    expect(within(topics).queryByRole("option", { name: "Chest pain" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search MCC topics"), { target: { value: "no such objective" } });
    expect(screen.getByText(/No matching topics/)).toBeInTheDocument();
  });

  it("keeps a failed save editable and can return to mixed practice", async () => {
    const onApply = vi.fn().mockRejectedValueOnce(new Error("Storage failed")).mockResolvedValue(undefined);
    render(<StudyFocusSettings focus={{ discipline: "medicine", objectiveId: "14" }} onApply={onApply} />);
    fireEvent.change(screen.getByLabelText("Practice"), { target: { value: "mixed" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save question focus");
    expect(screen.getByRole("button", { name: "Apply practice" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    await screen.findByText(/Practice saved/);
    expect(onApply).toHaveBeenLastCalledWith(null, false);
  });

  it("applies Review without replacing the saved focus and returns to Focused practice", async () => {
    const focus = { discipline: "medicine" as const, objectiveId: "14" };
    const onApply = vi.fn(async () => undefined);
    const { rerender } = render(<StudyFocusSettings focus={focus} reviewMode={false} onApply={onApply} />);
    fireEvent.change(screen.getByLabelText("Practice"), { target: { value: "review" } });
    expect(screen.queryByLabelText("MCC topic")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    await waitFor(() => expect(onApply).toHaveBeenLastCalledWith(focus, true));

    rerender(<StudyFocusSettings focus={focus} reviewMode onApply={onApply} />);
    fireEvent.change(screen.getByLabelText("Practice"), { target: { value: "focused" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply practice" }));
    await waitFor(() => expect(onApply).toHaveBeenLastCalledWith(focus, false));
  });
});
