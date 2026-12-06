import { z } from "zod";
import { DEFAULT_SPOKEN_LANGUAGE, SPOKEN_LANGUAGES, type SpokenLanguage, spokenLanguageOf } from "./spoken-language";

/**
 * Organization voicemail answers and records a message when nobody can take a call. It defaults to
 * disabled. The operator chooses in Settings (`voicemail.enabled` in `settings`) because automatic
 * answering changes what the caller hears and may incur incoming carrier charges. It answers only
 * when organization recording is enabled (`calls.recording_enabled`, decision 0018, choice 5A), so
 * one setting controls whether the company records voice. `voicemail.max_seconds` stops a voicemail
 * even during speech, between 5 and 300 seconds after the announcement, or at the default when
 * unset. `voicemail.language` selects the prerecorded announcement language (choice 1A).
 */
export const VOICEMAIL_ENABLED_SETTING = "voicemail.enabled";
export const VOICEMAIL_MAX_SECONDS_SETTING = "voicemail.max_seconds";
export const DEFAULT_VOICEMAIL_MAX_SECONDS = 60;
/** Highest maximum duration the operator can configure. This also caps live voicemail length. */
export const MAX_VOICEMAIL_SECONDS = 300;
export const voicemailMaxSecondsSchema = z.number().int().min(5).max(MAX_VOICEMAIL_SECONDS);

/**
 * Only `true` enables voicemail. Missing, `false`, strings, and numbers keep automatic answering
 * disabled.
 */
export function voicemailEnabledOf(stored: unknown): boolean {
  return stored === true;
}

/** Effective limit from `settings`. Use the default if missing or out of range. */
export function voicemailMaxSecondsOf(stored: unknown): number {
  const parsed = voicemailMaxSecondsSchema.safeParse(stored);
  return parsed.success ? parsed.data : DEFAULT_VOICEMAIL_MAX_SECONDS;
}

export const VOICEMAIL_LANGUAGE_SETTING = "voicemail.language";
/**
 * Languages with prerecorded announcements, one file each (`apps/voice/assets/voicemail-notice`).
 * `spoken-language.ts` is the shared source for the notice, the agent handoff greeting, and
 * calendar speech.
 */
export const VOICEMAIL_LANGUAGES = SPOKEN_LANGUAGES;
export type VoicemailLanguage = SpokenLanguage;
export const DEFAULT_VOICEMAIL_LANGUAGE: VoicemailLanguage = DEFAULT_SPOKEN_LANGUAGE;
export const voicemailLanguageSchema = z.enum(VOICEMAIL_LANGUAGES);

/**
 * Announcement language from `settings`. Default when missing or unknown. A regional tag such as
 * `en-US` selects its spoken language (`en`).
 */
export function voicemailLanguageOf(stored: unknown): VoicemailLanguage {
  return spokenLanguageOf(stored);
}
