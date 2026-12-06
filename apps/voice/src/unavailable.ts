import type { SpokenLanguage } from "@deskvoice/core";
import { messageOf, type Logger } from "./log";
import { readRecordedSpeech } from "./recorded-speech";
import type { CallTransport } from "./transport";

/**
 * Suspended-organization prompt (R8 design section 3.3,
 * `docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md`). Answer, play the
 * localized message that the number is temporarily unavailable, then hang up. Use prerecorded audio
 * from `scripts/fala-de-indisponivel/gerar.sh` without opening a voice engine or incurring provider
 * charges. The message does not disclose the reason for suspension. The call is already `refused`
 * with `end_reason = organization_suspended` before playback. Neither playback nor caller hang-up
 * changes that state.
 */
const NOTICE_DIR = new URL("../assets/unavailable-notice/", import.meta.url);

/** The refused call carries only its prompt language until audio connects. */
export interface UnavailableJob {
  language: SpokenLanguage;
}

/** A fala gravada, no formato em que a linha toca. */
export function unavailableNotice(language: SpokenLanguage): Promise<Buffer> {
  return readRecordedSpeech(NOTICE_DIR, "unavailable notice", language);
}

/**
 * Plays the prompt and hangs up without rejecting. If the prompt cannot be read, still disconnect
 * and retain the refusal.
 */
export async function playUnavailable(transport: CallTransport, job: UnavailableJob & { callId: string }, log: Logger): Promise<void> {
  try {
    transport.sendAudio(await unavailableNotice(job.language));
  } catch (error) {
    log("error", "could not play the unavailable notice; hanging up", { callId: job.callId, language: job.language, error: messageOf(error) });
  }
  try {
    await transport.hangup();
  } catch (error) {
    log("error", "could not hang up after the unavailable notice", { callId: job.callId, error: messageOf(error) });
    await transport.close().catch(() => undefined);
  }
}
