import { useEffect, useState } from "react";
import { studyRepository } from "../db/repository";
import { expandedGoalSchema } from "../lib/contracts";
import { disciplineSchema, type Discipline } from "../lib/blueprint";
import { disciplineLabels, focusObjectives, sameStudyFocus, studyFocusLabel, customFocusSchema, type CustomFocus, type StudyFocus } from "../lib/studyFocus";

type Props = {
  focus: StudyFocus;
  reviewMode?: boolean;
  onApply: (focus: StudyFocus, reviewMode: boolean) => Promise<void>;
};

export function StudyFocusSettings({ focus, reviewMode = false, onApply }: Props) {
  const [draft, setDraft] = useState(focus);
  const [reviewSelected, setReviewSelected] = useState(reviewMode);
  const [customSelected, setCustomSelected] = useState(focus?.discipline === "custom");
  const [goal, setGoal] = useState(focus?.discipline === "custom" ? focus.originalGoal : "");
  const [savedCustom, setSavedCustom] = useState<CustomFocus | null>(focus?.discipline === "custom" ? focus : null);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setDraft(focus);
    setReviewSelected(reviewMode);
    setCustomSelected(focus?.discipline === "custom");
    if (focus?.discipline === "custom") {
      setGoal(focus.originalGoal);
      setSavedCustom(focus);
    }
    setSearch("");
  }, [focus, reviewMode]);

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
      if (!reviewSelected && customSelected) {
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
      await onApply(reviewSelected ? focus : next, reviewSelected);
      setMessage("Practice saved. Changes apply to the next question.");
    } catch (error) {
      setError(reviewSelected ? "Could not save practice mode. Try again."
        : customSelected && error instanceof Error ? error.message : "Could not save question focus. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset className="focus-settings" disabled={saving}>
      <legend>Practice mode</legend>
      <label htmlFor="practice-focus">Practice</label>
      <select id="practice-focus" value={reviewSelected ? "review" : draft ? "focused" : "mixed"} onChange={(event) => {
        const value = event.target.value;
        if (value === "review") {
          setReviewSelected(true);
          setMessage("");
          setError("");
          return;
        }
        setReviewSelected(false);
        if (value === "mixed") {
          setCustomSelected(false);
          changeDraft(null);
        } else if (!draft) {
          changeDraft({ discipline: "medicine" });
        } else {
          setMessage("");
          setError("");
        }
      }}>
        <option value="mixed">Mixed practice</option>
        <option value="focused">Focused practice</option>
        <option value="review">Review missed questions</option>
      </select>
      {!reviewSelected && draft && <>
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
      <p className="settings-note">{reviewSelected ? "Review uses saved questions you missed or revealed. Your current question stays open until you choose Next." : `Active: ${studyFocusLabel(focus)}. Focus stays on until you return to mixed practice. Your current question stays open.`}</p>
      <button className="primary-button" type="button" disabled={saving || (reviewSelected ? reviewMode : !reviewMode && (customSelected ? !goal.trim() || (focus?.discipline === "custom" && goal.trim() === focus.originalGoal) : sameStudyFocus(draft, focus)))} onClick={() => void apply()}>{saving ? "Saving…" : "Apply practice"}</button>
      {message && <p className="settings-note" aria-live="polite">{message}</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
    </fieldset>
  );
}
