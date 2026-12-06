/** The languages used by prerecorded audio and fixed system speech. */
export const SPOKEN_LANGUAGES = ["pt-BR", "en", "es"] as const;
export type SpokenLanguage = (typeof SPOKEN_LANGUAGES)[number];
export const DEFAULT_SPOKEN_LANGUAGE: SpokenLanguage = "en";

/** The base language of a BCP 47 tag (`en-US` → `en`). */
const baseOf = (tag: string): string => tag.split("-")[0] ?? "";

/**
 * Matches a configured tag by its full value or base language. Portuguese maps to the recorded
 * Brazilian Portuguese variant. Missing, invalid and unsupported values use the English default.
 */
export function spokenLanguageOf(stored: unknown): SpokenLanguage {
  if (typeof stored !== "string") return DEFAULT_SPOKEN_LANGUAGE;
  const tag = stored.trim().toLowerCase();
  if (tag === "") return DEFAULT_SPOKEN_LANGUAGE;
  const exact = SPOKEN_LANGUAGES.find((language) => language.toLowerCase() === tag);
  if (exact) return exact;
  const base = baseOf(tag);
  const byPrefix = SPOKEN_LANGUAGES.find((language) => baseOf(language).toLowerCase() === base);
  return byPrefix ?? DEFAULT_SPOKEN_LANGUAGE;
}
