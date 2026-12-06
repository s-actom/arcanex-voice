/**
 * Both engines use this phrase to include agent vocabulary in the voice model's instructions.
 * Neither provider offers a vocabulary field for the conversational model. Their vocabulary fields
 * affect only side transcription (see each engine header). This phrase uses English, as does the
 * following "Speak only in …" instruction.
 */

/**
 * Without terms, return the original instructions so the provider message remains byte-for-byte
 * identical.
 */
export function instructionsWithVocabulary(instructions: string, vocabulary: readonly string[] | undefined): string {
  if (!vocabulary || vocabulary.length === 0) return instructions;
  return `${instructions}\n\nNames and terms that may come up in this call, spelled as written: ${vocabulary.join("; ")}.`;
}

/**
 * OpenAI transcription `prompt` as free text, as documented for `gpt-4o-transcribe`. Shared by the
 * OpenAI Realtime side transcription and the pipeline transcriber. Without terms, return
 * `undefined` and omit the field so the session setup stays the same.
 */
export function transcriptionPromptOf(vocabulary: readonly string[] | undefined): string | undefined {
  if (!vocabulary || vocabulary.length === 0) return undefined;
  return `Names and terms that may appear: ${vocabulary.join(", ")}.`;
}

/** Normalized words at the beginning of `prompt`. An echo can include them before the list. */
const PREAMBLE = ["names", "and", "terms", "that", "may", "appear"] as const;

/**
 * Words normalized for echo detection: lowercase, no accents, and every non-letter or non-digit
 * treated as a separator.
 */
export function transcriptWords(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter((word) => word !== "");
}

/**
 * Transcript echoes part or all of `prompt` without caller speech. `gpt-4o-mini-transcribe` can
 * repeat its own `prompt` on ambiguous audio, such as noise or breathing. After removing the
 * leading `prompt` words if present, treat the text as echo if it consists mostly of vocabulary: at
 * least one term and at most 10% of words (or 1 word) left over. Without the `prompt` opening, also
 * require at least 3 distinct matching terms in list order. Keep one or two isolated terms and
 * out-of-order terms as possible speech (DESA-588, C2).
 */
export function echoesTranscriptionPrompt(text: string, vocabulary: readonly string[] | undefined): boolean {
  if (!vocabulary || vocabulary.length === 0) return false;
  const words = transcriptWords(text);
  if (words.length === 0) return false;
  const terms = vocabulary.map(transcriptWords);
  const withPreamble = PREAMBLE.every((word, index) => words[index] === word);
  const matched: number[] = [];
  let leftover = 0;
  for (let at = withPreamble ? PREAMBLE.length : 0; at < words.length; ) {
    let best = -1;
    for (let index = 0; index < terms.length; index += 1) {
      const term = terms[index]!;
      if (term.length === 0 || (best >= 0 && term.length <= terms[best]!.length)) continue;
      if (term.every((word, offset) => words[at + offset] === word)) best = index;
    }
    if (best < 0) {
      leftover += 1;
      at += 1;
      continue;
    }
    matched.push(best);
    at += terms[best]!.length;
  }
  if (matched.length === 0) return false;
  if (leftover > Math.max(1, Math.floor(0.1 * words.length))) return false;
  if (withPreamble) return true;
  return new Set(matched).size >= 3 && matched.every((index, position) => position === 0 || index >= matched[position - 1]!);
}
