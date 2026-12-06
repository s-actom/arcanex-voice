"use client";

import { SpeakerHigh } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import type { AgentsDictionary } from "../../../../i18n/en/agents";
import { fill } from "../../../../i18n/locales";
import { Button, Field, Select } from "../../../../ui/kit";
import type { Engine } from "../../../../ui/types";
import { sampleFor, selectedVoice, type VoiceSample } from "./voice-sample";

/** The "Pipeline" anchor on the agent page is the target of the ElevenLabs hint. */
export const PIPELINE_BLOCK_ID = "pipeline";

/** Look up provider name from the engine's `provider`, or show an unknown provider as supplied. */
export const voiceProviderName = (t: AgentsDictionary, provider: string): string => t.voiceProviders[provider] ?? provider;

/**
 * Show the engine next to the provider without repeating it. "Gemini Live (Google)" becomes "Gemini Live"
 * when the provider is already written. Keep the original engine `label` elsewhere (Settings › IA, call, and
 * agent list), where it appears on its own.
 */
export const engineNameBeside = (label: string, provider: string): string => {
  const suffix = ` (${provider})`;
  return label.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
};

/**
 * Agent page "Voz" field (DESA-397, slice 1a). Group voices by provider and engine, play the selected voice
 * in the agent's language with "Ouvir", and show where to find ElevenLabs voices (the "Pipeline" block,
 * slice 5b-1). Exclude ElevenLabs voices because this engine cannot speak with them.
 */
export function VoiceField({ t, engine, voiceId, language, onChange }: { t: AgentsDictionary; engine: Engine | undefined; voiceId: string; language: string; onChange(next: string): void }) {
  const voices = engine?.voices ?? [];
  const defaultVoice = engine?.defaultVoice ?? null;
  const provider = engine ? voiceProviderName(t, engine.provider) : null;
  const engineName = engine && provider ? engineNameBeside(engine.label, provider) : null;
  const custom = voiceId !== "" && !voices.some((voice) => voice.id === voiceId);
  const options = (
    <>
      <option value="">{defaultVoice ? fill(t.voiceDefault, { voice: defaultVoice }) : t.voiceDefaultNone}</option>
      {voices.map((voice) => (
        <option key={voice.id} value={voice.id}>
          {[voice.id, voice.style, voice.recommended ? t.voiceRecommended : null].filter(Boolean).join(" · ")}
        </option>
      ))}
    </>
  );
  // The voice used for calls. It can be the engine default, and a saved voice no longer listed has no
  // sample.
  const heard = custom ? undefined : selectedVoice(voices, voiceId, defaultVoice);
  const offersVoice = voices.length > 0 || defaultVoice !== null;
  return (
    <div className="grid content-start gap-2">
      <Field label={t.voiceId} hint={engine && provider && offersVoice ? fill(t.voiceHint, { provider, engine: engineName ?? engine.label }) : undefined}>
        <Select value={voiceId} onChange={(event) => onChange(event.target.value)}>
          {engine && provider ? <optgroup label={`${provider} · ${engineName ?? engine.label}`}>{options}</optgroup> : options}
          {custom ? <option value={voiceId}>{fill(t.voiceCustom, { voice: voiceId })}</option> : null}
        </Select>
      </Field>
      {engine && offersVoice ? (
        // The key resets "não tocou" when a voice or language change selects another sample.
        <Listen key={`${engine.id}/${heard?.id ?? voiceId}/${language}`} t={t} voice={heard?.id ?? voiceId} sample={sampleFor(heard, language)} />
      ) : null}
      <p className="text-[0.87rem] text-muted">
        {t.voiceElevenLabs}{" "}
        {/* Find ElevenLabs voices in this page's "Pipeline" block (slice 5b-1) with the Listen button. */}
        <a href={`#${PIPELINE_BLOCK_ID}`} className="font-bold underline underline-offset-4">
          {t.voiceElevenLabsLink}
        </a>
      </p>
    </div>
  );
}

/**
 * Play the sample from the start. If `play()` rejects because the browser blocks it or the URL fails, call
 * `onFailed` so Listen always reports the failure. A missing audio element also fails.
 */
export async function playSample(element: Pick<HTMLAudioElement, "play" | "currentTime"> | null, onFailed: () => void): Promise<void> {
  if (!element) return onFailed();
  element.currentTime = 0;
  try {
    await element.play();
  } catch {
    onFailed();
  }
}

/**
 * "Ouvir" avoids downloading before a click (`preload="none"`) and reports the result when clicked. Used by
 * the engine voice field and the ElevenLabs voices in "Pipeline" (their `failedText` and `label`).
 */
export function Listen({ t, voice, sample, label, failedText }: { t: AgentsDictionary; voice: string; sample: VoiceSample | null; label?: string; failedText?: string }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [failed, setFailed] = useState(false);
  const play = () => {
    setFailed(false);
    void playSample(audio.current, () => setFailed(true));
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" icon={<SpeakerHigh size={18} aria-hidden />} disabled={sample === null} onClick={play} aria-label={label ?? fill(t.voiceListenLabel, { voice })}>
        {t.voiceListen}
      </Button>
      {sample ? <audio ref={audio} preload="none" src={sample.src} onError={() => setFailed(true)} /> : null}
      {sample === null ? <span className="text-[0.87rem] text-muted">{t.voiceNoSample}</span> : null}
      {sample?.inPortuguese ? <span className="text-[0.87rem] text-muted">{t.voiceSampleInPortuguese}</span> : null}
      {failed ? (
        <span role="alert" className="text-[0.87rem] text-fail">
          {failedText ?? t.voiceSampleFailed}
        </span>
      ) : null}
    </div>
  );
}
