import { readFile } from "node:fs/promises";
import { parseRecordedSpeech, type SpokenLanguage } from "@deskvoice/core";

/**
 * Prerecorded mono PCM16 at 8 kHz, the line's playout format. Used for the voicemail prompt
 * (`voicemail.ts`) and suspended-organization notice (`unavailable.ts`). Versioned scripts generate
 * it (`scripts/aviso-da-caixa-postal/gerar.sh`, `scripts/fala-de-indisponivel/gerar.sh`). Reject
 * other formats so they cannot play as noise. Use the same `parseRecordedSpeech` from
 * `@deskvoice/core` that the dashboard uses for IVR prompts.
 */
export async function readRecordedSpeech(dir: URL, label: string, language: SpokenLanguage): Promise<Buffer> {
  return parseRecordedSpeech(await readFile(new URL(`${language}.wav`, dir)), `${label} ${language}`);
}
