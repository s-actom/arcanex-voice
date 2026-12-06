import { fill } from "../i18n/locales";
import type { PrivacyDictionary } from "../i18n/en/privacy";

/**
 * Before submission, the memory retention screen rejects values outside 30 to 365 or above transcript
 * retention (decision 2A). The route checks both rules again.
 */
export function notesRetentionProblem(
  value: string,
  limits: { minDays: number; maxDays: number; transcriptDays: number | null },
  t: Pick<PrivacyDictionary, "notesOutOfRange" | "notesAboveTranscripts">,
): string | null {
  const days = Number(value);
  if (value.trim() === "" || !Number.isInteger(days) || days < limits.minDays || days > limits.maxDays) return fill(t.notesOutOfRange, { min: limits.minDays, max: limits.maxDays });
  if (limits.transcriptDays !== null && days > limits.transcriptDays) return fill(t.notesAboveTranscripts, { days: limits.transcriptDays });
  return null;
}

/** Shortening memory retention deletes older notes and requires confirmation. Extending it or keeping it the same preserves them. */
export const notesRetentionNeedsConfirm = (next: number, current: number): boolean => next < current;
