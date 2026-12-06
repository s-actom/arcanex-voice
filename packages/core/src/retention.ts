import { z } from "zod";

/**
 * Per-organization transcript retention in days (`transcripts.retention_days` in `settings`). If
 * unset, retain indefinitely, as before the setting existed. A minimum of 30 days protects recent
 * conversations that still need summarizing or may need review by staff.
 */
export const TRANSCRIPT_RETENTION_SETTING = "transcripts.retention_days";
export const MIN_TRANSCRIPT_RETENTION_DAYS = 30;
export const MAX_TRANSCRIPT_RETENTION_DAYS = 3650;
export const transcriptRetentionSchema = z.number().int().min(MIN_TRANSCRIPT_RETENTION_DAYS).max(MAX_TRANSCRIPT_RETENTION_DAYS);

/** Task that enforces retention (`apps/routines/src/routines/purge_transcripts.ts`). */
export const PURGE_TRANSCRIPTS_TASK = "purge_transcripts";

/**
 * Effective retention from `settings`. Missing or invalid values mean keep indefinitely, which
 * prevents accidental deletion.
 */
export function transcriptRetentionOf(stored: unknown): number | null {
  const parsed = transcriptRetentionSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}
