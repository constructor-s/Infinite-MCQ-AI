import type { QuestionDraft } from "./questionDraft.js";

export function optionLengthMetrics(question: Pick<QuestionDraft, "correctAnswer" | "distractors">) {
  const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean).length;
  const correctWords = words(question.correctAnswer);
  const distractors = question.distractors.map((text) => ({ text, words: words(text) }));
  const lengths = distractors.map(({ words }) => words).sort((a, b) => a - b);
  const distractorMedianWords = (lengths[1] + lengths[2]) / 2;
  const maximumKeyWords = Math.floor(Math.max(5, distractorMedianWords + 2, distractorMedianWords * 115 / 100));
  return { correctWords, distractors, distractorMedianWords,
    maximumKeyWords,
    exceedsLimit: correctWords > maximumKeyWords };
}

export function optionLengthIssue(question: Pick<QuestionDraft, "correctAnswer" | "distractors">): string | undefined {
  const { correctWords, distractorMedianWords, maximumKeyWords, exceedsLimit } = optionLengthMetrics(question);
  if (!exceedsLimit) return undefined;
  return `The correct answer has ${correctWords} words; the distractor median is ${distractorMedianWords}, allowing at most ${maximumKeyWords} words. Rewrite the distractors as substantive near-misses of comparable length, or shorten the key while retaining necessary meaning. Keep one best answer and write teaching for the final choices; do not add filler.`;
}
