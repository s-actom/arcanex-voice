import { checkVocabulary, VOCABULARY_MAX_TERM_LENGTH, VOCABULARY_MAX_TERMS, type VocabularyProblem, type VocabularyResult } from "@deskvoice/core/vocabulary";
import { fill } from "../i18n/locales";
import type { AgentsDictionary } from "../i18n/en/agents";

/**
 * The vocabulary field is a text box with one term per line. The panel splits the text and validates it
 * using `checkVocabulary`, the same function as API.
 *
 * Ignore trailing blank lines, such as when a person presses Enter for the next term. Keep blank lines in
 * the middle so validation rejects them as empty terms, just as API does.
 */
export function vocabularyLines(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines;
}

export interface VocabularyField {
  /** Number of terms entered for counter "N de 50". */
  count: number;
  result: VocabularyResult;
}

export function readVocabulary(text: string): VocabularyField {
  const lines = vocabularyLines(text);
  return { count: lines.length, result: checkVocabulary(lines) };
}

/** Localized refusal reason. The term's position is its line number in the box. */
export function vocabularyErrorText(problem: VocabularyProblem, t: AgentsDictionary): string {
  switch (problem.kind) {
    case "too_many":
      return fill(t.vocabularyTooMany, { max: VOCABULARY_MAX_TERMS, n: problem.count });
    case "forbidden":
      return fill(t.vocabularyForbidden, { line: problem.position });
    case "empty":
      return fill(t.vocabularyEmpty, { line: problem.position });
    case "too_long":
      return fill(t.vocabularyTooLong, { line: problem.position, length: problem.length, max: VOCABULARY_MAX_TERM_LENGTH });
    case "repeated":
      return fill(t.vocabularyRepeated, { line: problem.position, term: problem.term });
  }
}

export const vocabularyCountText = (count: number, t: AgentsDictionary): string => fill(t.vocabularyCount, { n: count, max: VOCABULARY_MAX_TERMS });
