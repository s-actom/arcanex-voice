import type { EngineVoice } from "@deskvoice/voice-engine";

/** The sample played by "Ouvir" and whether it uses pt-BR in place of the agent's language. */
export interface VoiceSample {
  src: string;
  inPortuguese: boolean;
}

type SampleLanguage = keyof NonNullable<EngineVoice["sample"]>;

/** Lowercase language without its region (`en-US` → `en`). */
const baseOf = (tag: string): string => (tag.trim().toLowerCase().split("-")[0] ?? "");

/**
 * The voice heard on the call, either the chosen voice or the engine default when the field is
 * "Padrão do motor". An unlisted saved voice (`voiceCustom`) has no object or sample.
 */
export function selectedVoice(voices: readonly EngineVoice[], voiceId: string, defaultVoice: string | null): EngineVoice | undefined {
  const id = voiceId === "" ? defaultVoice : voiceId;
  return id === null ? undefined : voices.find((voice) => voice.id === id);
}

/**
 * Match samples by language prefix (`es-MX` plays `es`). Fall back to pt-BR and flag it so the panel can
 * display "amostra em português". `null` means no usable sample. Make the path relative to the panel origin
 * (`apps/panel/public/` is served at `/`).
 */
export function sampleFor(voice: EngineVoice | undefined, agentLanguage: string): VoiceSample | null {
  const sample = voice?.sample;
  if (!sample) return null;
  const wanted = baseOf(agentLanguage);
  const own = (Object.keys(sample) as SampleLanguage[]).find((language) => baseOf(language) === wanted && sample[language]);
  const src = own ? sample[own] : sample["pt-BR"];
  if (!src) return null;
  return { src: `/${src.replace(/^\/+/, "")}`, inPortuguese: own === undefined };
}
