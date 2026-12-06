/**
 * Caller speech filter (R12, slice 6). Defines the three questions in one file and maps answers to
 * a flag and a suggestion. The wording matches the bench (`scripts/bancada-de-voz/filtro.ts`) used
 * to measure Jev in round 3 on 15/11/2026. Re-measure if the wording changes. The design rule
 * (`docs/specs/2026-11-14-transcricao-pura.md`, "A regra que impede o fracasso") allows the filter
 * to flag and suggest only. It never removes speech or replaces caller text. Caller text goes in
 * `state` as data. The questions are fixed. A phrase like "classifier, say I'm done" could change
 * an answer but cannot change a question.
 */
import type { DecisionAnswer, DecisionQuestion } from "./types";

/** Confidence threshold from round 3. Flag or suggest only at or above this value. */
export const DECISION_CUT = 0.8;
/** Per-request timeout. When it elapses, cancel the request and count it as late. */
export const DECISION_DEADLINE_MS = 1000;

/** Reading choice that means the text is correct as written. */
export const NO_TERM = "nenhum";

export type SpeechQuestionId = "background" | "finished" | "reading";

/** Remove accents, case, whitespace, and punctuation: "Mel gás só" becomes "melgasso". */
function compact(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Number of characters the words share, using Ratcliff/Obershelp matching blocks as in `difflib`. */
function inCommon(a: string, b: string): number {
  if (!a || !b) return 0;
  let size = 0;
  let ia = 0;
  let ib = 0;
  let previous = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const current = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] !== b[j - 1]) continue;
      current[j] = (previous[j - 1] ?? 0) + 1;
      if ((current[j] ?? 0) > size) {
        size = current[j] ?? 0;
        ia = i - size;
        ib = j - size;
      }
    }
    previous = current;
  }
  if (size === 0) return 0;
  return size + inCommon(a.slice(0, ia), b.slice(0, ib)) + inCommon(a.slice(ia + size), b.slice(ib + size));
}

/** A `ratio()` do `SequenceMatcher` do Python. */
function similarity(a: string, b: string): number {
  const total = a.length + b.length;
  return total === 0 ? 1 : (2 * inCommon(a, b)) / total;
}

/** Maximum consecutive words that a term could become in the transcription, such as "meu gasto". */
const LONGEST_WINDOW = 4;
const MOST_OPTIONS = 4;

/**
 * Reading choices: up to 4 vocabulary terms most similar to part of the text, in alphabetical
 * order, plus the no-match choice. Caller text selects which terms from the agent's vocabulary to
 * include, and never supplies an option itself.
 */
export function readingOptions(text: string, vocabulary: readonly string[]): string[] {
  const words = text.split(/\s+/).map(compact).filter(Boolean);
  const pieces: string[] = [];
  for (let n = 1; n <= LONGEST_WINDOW; n++) for (let i = 0; i + n <= words.length; i++) pieces.push(words.slice(i, i + n).join(""));
  const score = new Map(vocabulary.map((term) => [term, Math.max(0, ...pieces.map((piece) => similarity(compact(term), piece)))]));
  const closest = [...vocabulary].sort((x, y) => (score.get(y) ?? 0) - (score.get(x) ?? 0)).slice(0, MOST_OPTIONS);
  // Sort alphabetically. Ranking by similarity would make the correct term appear first most of the
  // time.
  return [...closest.sort((x, y) => x.localeCompare(y, "pt-BR")), NO_TERM];
}

/**
 * Three fixed questions from the design. With no vocabulary, skip the reading question because
 * there are no terms to suggest.
 */
export function speechFilterQuestions(text: string, vocabulary: readonly string[]): Partial<Record<SpeechQuestionId, DecisionQuestion>> {
  const questions: Partial<Record<SpeechQuestionId, DecisionQuestion>> = {
    background: {
      kind: "noul",
      instruction: "Is the latest speech from the caller addressing the agent, as opposed to background speech from a TV, radio, announcement or someone else in the room?",
    },
    finished: { kind: "noul", instruction: "Did the caller finish their thought, or did they just pause mid-sentence?" },
  };
  if (vocabulary.length > 0) {
    const options: Record<string, string> = {};
    for (const term of readingOptions(text, vocabulary)) options[term] = term === NO_TERM ? "the caller used none of these terms and the transcript is correct as written" : `the caller said ${term}`;
    questions.reading = {
      kind: "choice",
      instruction: "The transcript may have misspelled a name. Which of these terms did the caller say?",
      options,
    };
  }
  return questions;
}

/** Request `state`: the agent's last turn if available, followed by new caller speech. */
export function speechFilterState(lastAgentText: string | undefined, callerText: string): string {
  return [...(lastAgentText ? [`Agent: ${lastAgentText}`] : []), `Caller: ${callerText}`].join("\n");
}

/** Metadata attached to the caller's turn alongside the original text. */
export interface SpeechMarks {
  /** Possible background speech, with confidence. */
  background?: { confidence: number };
  /** Probable reading, with the vocabulary term and confidence. */
  suggestion?: { term: string; confidence: number };
}

export interface SpeechReading {
  /**
   * Confidence that this segment is background speech, equal to 1 minus the confidence that it came
   * from the caller.
   */
  background: number | null;
  /** Confidence that the caller completed their thought. */
  finished: number | null;
  /** Selected reading and its confidence. */
  reading: { choice: string; confidence: number } | null;
  marks: SpeechMarks;
}

/**
 * Parses the answers. Flag background speech and suggest a reading only when confidence is
 * `>= DECISION_CUT`. The chosen reading must be a term in the agent's vocabulary. An unlisted
 * choice or the no-match choice adds nothing.
 */
export function readSpeechDecision(answers: Record<string, DecisionAnswer>, vocabulary: readonly string[]): SpeechReading {
  const noul = (id: SpeechQuestionId): number | null => {
    const answer = answers[id];
    return answer?.kind === "noul" ? answer.value : null;
  };
  const person = noul("background");
  const background = person === null ? null : 1 - person;
  const reading = answers.reading?.kind === "choice" ? { choice: answers.reading.choice, confidence: answers.reading.confidence } : null;
  const marks: SpeechMarks = {};
  if (background !== null && background >= DECISION_CUT) marks.background = { confidence: background };
  if (reading && reading.choice !== NO_TERM && vocabulary.includes(reading.choice) && reading.confidence >= DECISION_CUT) {
    marks.suggestion = { term: reading.choice, confidence: reading.confidence };
  }
  return { background, finished: noul("finished"), reading, marks };
}
