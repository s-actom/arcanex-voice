/**
 * Agent vocabulary: names and terms the agent should expect to hear on a call. The API and panel
 * use one validation rule. ARCANEX Voice sets the limits because Gemini Live and OpenAI Realtime do not
 * publish their own (design `docs/specs/2026-11-13-ouvido-vocabulario-e-diagnostico.md`). No
 * database dependency: importing `@deskvoice/core/vocabulary` keeps the rest of the package,
 * including `pg`, out of the browser.
 */

export const VOCABULARY_MAX_TERMS = 50;
export const VOCABULARY_MAX_TERM_LENGTH = 60;

// Line breaks, control characters (C0, DEL, and C1), and `<` or `>`. Vocabulary terms need none of
// them, and angle brackets could open markup in the model's instructions.
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f<>]/;

/** Structured refusal code for localized panel errors. `position` starts at 1, as in `reason`. */
export type VocabularyProblem =
  | { kind: "too_many"; count: number }
  | { kind: "forbidden"; position: number }
  | { kind: "empty"; position: number }
  | { kind: "too_long"; position: number; length: number }
  | { kind: "repeated"; position: number; term: string };

export type VocabularyResult = { ok: true; terms: string[] } | { ok: false; reason: string; problem: VocabularyProblem };

/**
 * Checks the whole list and returns trimmed terms in the received order, or the first refusal.
 * `reason` is in English, consistent with other API validation messages. `problem` is for the
 * panel.
 */
export function checkVocabulary(input: readonly string[]): VocabularyResult {
  if (input.length > VOCABULARY_MAX_TERMS) {
    return { ok: false, reason: `at most ${VOCABULARY_MAX_TERMS} terms (got ${input.length})`, problem: { kind: "too_many", count: input.length } };
  }
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of input.entries()) {
    const number = index + 1;
    const position = `term ${number}`;
    if (FORBIDDEN.test(raw)) {
      return { ok: false, reason: `${position} cannot contain line breaks, control characters, '<' or '>'`, problem: { kind: "forbidden", position: number } };
    }
    const term = raw.trim();
    const length = [...term].length;
    if (length === 0) return { ok: false, reason: `${position} is empty`, problem: { kind: "empty", position: number } };
    if (length > VOCABULARY_MAX_TERM_LENGTH) {
      return {
        ok: false,
        reason: `${position} has ${length} characters; the limit is ${VOCABULARY_MAX_TERM_LENGTH}`,
        problem: { kind: "too_long", position: number, length },
      };
    }
    const key = term.toLocaleLowerCase("und");
    if (seen.has(key)) return { ok: false, reason: `${position} repeats "${term}"`, problem: { kind: "repeated", position: number, term } };
    seen.add(key);
    terms.push(term);
  }
  return { ok: true, terms };
}
