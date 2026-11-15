import { useEffect, useState } from "react";
import { studyRepository } from "../db/repository";
import { expandedGoalSchema } from "../lib/contracts";
import { disciplineSchema, type Discipline } from "../lib/blueprint";
import { disciplineLabels, focusObjectives, sameStudyFocus, studyFocusLabel, customFocusSchema, type CustomFocus, type StudyFocus } from "../lib/studyFocus";

type Props = {
  focus: StudyFocus;
  onApply: (focus: StudyFocus) => Promise<void>;
};

export function StudyFocusSettings({ focus, onApply }: Props) {
  const [draft, setDraft] = useState(focus);
  const [customSelected, setCustomSelected] = useState(focus?.discipline === "custom");
  const [goal, setGoal] = useState(focus?.discipline === "custom" ? focus.originalGoal : "");
  const [savedCustom, setSavedCustom] = useState<CustomFocus | null>(focus?.discipline === "custom" ? focus : null);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setDraft(focus);
    setCustomSelected(focus?.discipline === "custom");
    if (focus?.discipline === "custom") {
      setGoal(focus.originalGoal);
      setSavedCustom(focus);
    }
    setSearch("");
  }, [focus]);

  useEffect(() => {
    void studyRepository.getSetting("lastCustomFocus", null).then((stored) => {
      const parsed = customFocusSchema.safeParse(stored);
      if (parsed.success) {
        setSavedCustom((current) => current ?? parsed.data);
        setGoal((current) => current || parsed.data.originalGoal);
      }
    }).catch(() => { /* A saved goal can be loaded again when settings reopen. */ });
  }, []);

  const topics = draft && draft.discipline !== "custom" ? focusObjectives(draft.discipline) : [];
  const matching = topics.filter((topic) => topic.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  // Keep the selected option representable while the search text changes.
  const selected = topics.find((topic) => topic.id === (draft?.discipline === "custom" ? undefined : draft?.objectiveId));
  const options = selected && !matching.includes(selected) ? [selected, ...matching] : matching;

  const changeDraft = (next: StudyFocus) => {
    setDraft(next);
    setMessage("");
    setError("");
  };

  const apply = async () => {
    setSaving(true);
    setError("");
    try {
      let next = draft;
      if (customSelected) {
        const originalGoal = goal.trim();
        if (!originalGoal || originalGoal.length > 2000) throw new Error("Enter a goal of 1–2,000 characters.");
        let custom = savedCustom;
        if (!custom || custom.originalGoal !== originalGoal) {
          const model = await studyRepository.getSetting("selectedModel", "gemini-3.5-flash-lite");
          const response = await fetch("/api/questions/expand-goal", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ goal: originalGoal, model }),
            signal: AbortSignal.timeout(65_000)
          });
          if (!response.ok) throw new Error("Could not expand your goal. Try applying again.");
          const { objective } = expandedGoalSchema.parse(await response.json());
          custom = { discipline: "custom", goalId: crypto.randomUUID(), originalGoal, objective };
        }
        await studyRepository.setSetting("lastCustomFocus", custom);
        setSavedCustom(custom);
        next = custom;
      }
      await onApply(next);
      setMessage("Focus saved. Changes apply to the next question.");
    } catch (error) {
      setError(customSelected && error instanceof Error ? error.message : "Could not save question focus. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset className="focus-settings" disabled={saving}>
      <legend>Question focus</legend>
      <label htmlFor="practice-focus">Practice</label>
      <select id="practice-focus" value={draft ? "focused" : "mixed"} onChange={(event) => {
        setCustomSelected(false);
        changeDraft(event.target.value === "mixed" ? null : { discipline: "medicine" });
        setSearch("");
      }}>
        <option value="mixed">Mixed practice</option>
        <option value="focused">Focused practice</option>
      </select>
      {draft && <>
        <label htmlFor="focus-discipline">Discipline</label>
        <select id="focus-discipline" value={customSelected ? "custom" : draft.discipline} onChange={(event) => {
          const custom = event.target.value === "custom";
          setCustomSelected(custom);
          changeDraft(custom ? (savedCustom ?? { discipline: "medicine" }) : { discipline: event.target.value as Discipline });
          setSearch("");
        }}>
          {disciplineSchema.options.map((discipline) => <option key={discipline} value={discipline}>{disciplineLabels[discipline]}</option>)}
          <option value="custom">Custom</option>
        </select>
        {customSelected ? <>
          <label htmlFor="custom-goal">Custom goal</label>
          <textarea id="custom-goal" value={goal} maxLength={2000}
            onChange={(event) => { setGoal(event.target.value); setMessage(""); setError(""); }}
            placeholder="What would you like to practise?" />
          <p className="settings-note">Your goal is expanded once and reused for this question queue.</p>
        </> : <>
          <label htmlFor="focus-search">Search MCC topics</label>
          <input id="focus-search" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="e.g. chest pain" />
          <label htmlFor="focus-objective">MCC topic</label>
          <select id="focus-objective" value={draft.discipline === "custom" ? "" : draft.objectiveId ?? ""} onChange={(event) => changeDraft({
            discipline: draft.discipline as Discipline, ...(event.target.value ? { objectiveId: event.target.value } : {})
          })}>
            <option value="">All topics</option>
            {options.map((topic) => <option key={topic.id} value={topic.id}>{topic.title}</option>)}
          </select>
          {matching.length === 0 && <p className="settings-note">No matching topics. Try another search.</p>}
        </>}
      </>}
      <p className="settings-note">Active: {studyFocusLabel(focus)}. Focus stays on until you return to mixed practice. Your current question stays open.</p>
      <button className="primary-button" type="button" disabled={saving || (customSelected ? !goal.trim() || (focus?.discipline === "custom" && goal.trim() === focus.originalGoal) : sameStudyFocus(draft, focus))} onClick={() => void apply()}>{saving ? "Saving…" : "Apply focus"}</button>
      {message && <p className="settings-note" aria-live="polite">{message}</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
    </fieldset>
  );
}
