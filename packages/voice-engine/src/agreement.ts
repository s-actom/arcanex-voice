/**
 * Short acknowledgments such as "aham", "sim", and "tá" usually mean the caller is listening
 * (pipeline design, slice 6, "Pendência antes da ligação real", R-lista rule, and reviewer note in
 * #573). While the brain is responding, text made entirely of listed terms does not interrupt the
 * agent. Lowercase the text, strip punctuation and accents, and split it into words. The list for
 * the agent's language must cover every word, including phrases such as "got it". An unlisted word
 * such as "não", "mas", or a number makes the text an interruption. A growing partial such as "sim,
 * mas..." interrupts at its first unlisted word. The lists never include "Não", "no", "espera", or
 * "wait". With no list for the language, nothing counts as an acknowledgment and everything
 * interrupts, as before. The false interruption rate and missed interruption rate are unmeasured.
 * The transcription engine can return "Ahã" or "Hum hum". The R12 bench measures false
 * interruptions with 40 acknowledgments and 40 interruptions per language. Native speakers have not
 * reviewed the English or Spanish lists.
 */

/** Language-specific lists from the design. Compare hyphens as spaces ("uh-huh" becomes "uh huh"). */
export const AGREEMENT_TERMS: Readonly<Record<string, readonly string[]>> = {
  pt: ["aham", "uhum", "hum", "hã", "sim", "é", "tá", "certo", "ok", "isso", "entendi", "sei"],
  en: ["uh-huh", "mhm", "hmm", "yeah", "yes", "ok", "okay", "right", "sure", "got it", "i see"],
  es: ["ajá", "mhm", "sí", "vale", "claro", "ok", "entiendo", "ya"],
};

/** Lowercase, without accents, with only space-separated letters and digits. */
const words = (text: string): string[] =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

const lists = new Map(Object.entries(AGREEMENT_TERMS).map(([language, terms]) => [language, terms.map(words)]));

/** The list for the agent's language (`pt-BR` uses `pt`), if one exists. */
const termsOf = (language: string): string[][] | undefined => lists.get(language.toLowerCase().split(/[-_]/)[0] ?? "");

/**
 * True when the text contains words and all of them form acknowledgments in the agent's language.
 * Empty text contains no acknowledgment and a separate rule already keeps it from interrupting.
 */
export function isAgreementOnly(text: string, language: string): boolean {
  const terms = termsOf(language);
  if (!terms) return false;
  const said = words(text);
  if (said.length === 0) return false;
  // Match from left to right, trying the longest term first: "got it" before "got".
  const covered = new Array<boolean>(said.length + 1).fill(false);
  covered[0] = true;
  for (let at = 0; at < said.length; at++) {
    if (!covered[at]) continue;
    for (const term of terms) {
      if (term.every((word, index) => said[at + index] === word)) covered[at + term.length] = true;
    }
  }
  return covered[said.length] === true;
}
