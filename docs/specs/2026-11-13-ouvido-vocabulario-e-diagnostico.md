<a name="ouvido-o-agente-entende-nomes-e-termos-vocabulário-e-diagnóstico"></a>

# Recognition of names and terms: vocabulary and diagnosis

> November 13, 2026. November roadmap item R3 (DESA-10). Author: architect.
> The original owner's report was "Eu falo Rafael Melgaço, ele entende rafael meu gasto."
>
> November 17 status: stages 1 and 2 were on `main`. PR #161 shipped upsampling without spectral
> images. PR #199 added vocabulary through `VoiceSessionConfig.vocabulary` without a panel field.
> The verifier approved the code in draft PR #290 for stage 3, the panel field. It still required
> evidence that both engines accept 50 terms of 60 characters. Gemini accepted `customVocabulary`
> on November 17 without proving the size limit. No OpenAI result was recorded. Stage 4, using
> real provider audio, had not run and had no results section. The following is the pre-implementation design.

<a name="problema"></a>

## Problem

A name spoken during a call appears incorrectly in the transcript. Three distinct causes need
separate remedies:

1. **Parallel transcription.** What the panel shows as caller speech comes from a provider's
   separate recognizer, running alongside the conversation model. Gemini Live uses
   `inputAudioTranscription`. OpenAI Realtime uses `gpt-4o-mini-transcribe`. See
   `packages/voice-engine/src/engines/*.ts`. The conversation model might hear "Melgaço" while
   the panel shows "meu gasto".
2. **The conversation model.** The voice model hears audio directly. If it mishears the name,
   the agent can repeat or act on the wrong one.
3. **The audio path.** Every channel crosses the 8 kHz bridge (`SAMPLE_RATE = 8000` in
   `apps/voice/src/transport.ts`). Conversion on the way to the provider can degrade the sound.

<a name="diagnóstico"></a>

## Diagnosis

<a name="o-que-foi-medido-1311-por-leitura-do-código-e-com-tons-gerados-sem-voz-de-pessoa"></a>

### Code and synthetic-tone measurements on November 13

Generate sine waves, run them through `packages/voice-engine/src/resample.ts` at `origin/main`
commit `feb0dee`, and estimate magnitude with a Hann-windowed DFT. The measurement script ran on
Node 24. It used no human speech.

| Path | Measurement | Result |
|---|---|---|
| Gemini, 8 kHz bridge → 16 kHz (`resample`, linear interpolation) | Spectral image at `8000 − f` Hz relative to the tone | 1 kHz: **−28 dB** at 7 kHz · 2 kHz: **−15 dB** at 6 kHz · 3 kHz: **−7 dB** at 5 kHz · 3.4 kHz: **−4 dB** at 4.6 kHz |
| Same Gemini path | Attenuation of the original tone | 1 kHz: −0.3 dB · 2 kHz: −1.4 dB · 3 kHz: −3.2 dB · 3.4 kHz: −4.2 dB |
| WhatsApp, 16 kHz → 8 kHz bridge → 16 kHz | Remaining tone | 3 kHz: −3.4 dB · 5 kHz: −69 dB · 6 kHz: −95 dB |
| OpenAI, PCM16 → μ-law → PCM16 (1 kHz) | Signal-to-noise ratio | Amplitude 300: 34.5 dB · 3000: 47.1 dB · 20000: 38.9 dB |

- **Gemini upsampling defect.** The 8-to-16 kHz conversion had no filter. It created mirrored
  copies of speech between 4 and 8 kHz, only 4 to 15 dB below the original, in the frequency
  range of sounds such as "s", "ç", "f", and "x". It also weakened the 3 to 3.4 kHz band by
  3 to 4 dB. Downsampling already used a low-pass filter before decimation. WhatsApp used the
  same unfiltered upsampling on agent speech in `apps/voice/src/whatsapp-transport.ts`.
  Stage 1 addresses both paths.
- **Bridge bandwidth.** WhatsApp (16 kHz) and the browser (48 kHz) downsample to 8 kHz at the
  bridge. Frequencies above 4 kHz are removed (−69 dB at 5 kHz). The provider gets phone-band
  audio even when the source has wider bandwidth. A wider bridge would change `pcm16_8k`
  across every transport and engine, so it remains outside this design.
- **OpenAI.** The path uses 8 kHz μ-law without resampling. The measured 35 to 47 dB round-trip
  signal-to-noise ratio reflects the phone network's G.711 encoding.
- **Volume.** The path applies no gain or normalization. `toBuffer` saturates samples beyond
  ±32767. There was no basis for a volume change without real audio measurements.

<a name="o-que-não-foi-medido"></a>

### Unverified behavior

- Whether the reported error came from the parallel transcript or the conversation model.
  A provider run with a key and measured spend was deferred to stage 4, subject to approval.
- Whether the owner called through SIP, WhatsApp, or a browser. The stage 1 defect affects
  Gemini and outgoing WhatsApp audio. The input bandwidth limit affects WhatsApp and browser calls.
- Whether spectral images worsen Gemini recognition. The tone measurements establish the
  images and their levels, without measuring recognition.
- Whether a wideband bridge would improve recognition.
- No human voice or provider call was used in this measurement.

<a name="mecanismo-de-cada-provedor-fonte-e-data"></a>

## Provider mechanisms recorded on November 13, 2026

| Engine | Parallel transcription | Conversation model |
|---|---|---|
| `gemini-live` | `setup.inputAudioTranscription.customVocabulary[]`. The [Live API reference](https://aistudio.google.com/api-reference/live) documents phrase biasing in `AudioTranscriptionConfig` without a format, count, or length limit. The earlier reference was `ai.google.dev/api/live` | `setup` has no vocabulary field for the voice model. Send terms through `systemInstruction` |
| `openai-realtime` | `session.audio.input.transcription.prompt`. The [Realtime reference](https://developers.openai.com/api/docs/api-reference/realtime) describes keyword lists for `whisper-1` and free text for `gpt-4o-transcribe` and variants. Its `RealtimeAudioConfig.input.transcription` entry did not describe the effect on `gpt-4o-mini-transcribe`, the model used here | The voice model has no vocabulary field. Send terms through `instructions` |

The [OpenAI real-time transcription guide](https://developers.openai.com/api/docs/guides/realtime-transcription)
only showed `keywords` with `type: "transcription"` and `gpt-live-transcribe`. It did not
confirm support in `type: "realtime"` sessions, so that field stays outside the contract.

<a name="contrato"></a>

## Contract

<a name="dado"></a>

### Data

- Add `agents.vocabulary text[] not null default '{}'` in a new migration,
  `db/migrations/AAAAMMDDTHHMMSS_vocabulario_do_agente.sql`.
- Use one validation rule in the API and panel, placed in `packages/core` or by the agent shape.
  After trimming, require 1 to 60 characters, no line breaks, control characters, `<`, or `>`.
  Reject case-insensitive duplicates. Allow up to 50 terms. These are project limits. Neither
  provider had published its own limit at the time.

<a name="motor"></a>

### Engine

- Add `VoiceSessionConfig.vocabulary?: readonly string[]` to `packages/voice-engine/src/types.ts`.
  Document that this is a recognition hint reusable by the R5 pipeline.
- Load the column with the agent in `apps/voice/src/call-session.ts` and pass it to the engine.
- Preserve the exact existing provider payload when the vocabulary is empty or absent.
  Existing installations see no change until the field is populated.
- With terms present:
  - **Both models:** Add one paragraph after the agent instructions and before "Speak only in …",
    in the same language as that sentence. Use one shared phrase in `packages/voice-engine`:
    `Names and terms that may come up in this call, spelled as written: <termo>; <termo>.`
  - **Gemini:** `inputAudioTranscription: { languageCodes: [...], customVocabulary: [...termos] }`.
  - **OpenAI:** `transcription: { model, language, prompt }`, with
    `Names and terms that may appear: <termo>, <termo>.` as free text.
  - **Simulated engine:** Ignore the vocabulary.
- Update each engine's source notes and unverified-provider list with Live API acceptance of
  `customVocabulary` (reference only), whether `prompt` affects `gpt-4o-mini-transcribe`, and
  the valid prompt length.

<a name="conversão-de-áudio"></a>

### Audio conversion

- When upsampling, run the result through the existing `lowPass` below the source Nyquist
  frequency to suppress spectral images.
- Continue resampling chunks independently. Gemini's stateful `ponytail` approach remains outside scope.

<a name="fatias"></a>

## Implementation stages

Use one draft PR against `main` and one `.changes/` fragment per stage.

<a name="fatia-1-subida-de-taxa-sem-imagem-espelhada"></a>

### Stage 1: Suppress spectral images when upsampling

Change `packages/voice-engine/src/resample.ts` and its test. With generated tones, verify:

- On 8-to-16 kHz conversion, the image at `8000 − f` is at least 40 dB below the tone for
  f = 1, 2, 3, and 3.4 kHz.
- Tones from 300 Hz to 3 kHz lose no more than 1 dB.
- Existing `resample` tests pass and downsampling behavior remains unchanged.

The user outcome is that Gemini no longer receives the artificial hiss above 4 kHz. A filter
that loses more than 1 dB at 3 kHz or noticeably delays calls fails even if the image is removed.
Measure the time to resample one second of audio and record it in the PR as the first baseline.

<a name="fatia-2-vocabulário-de-ponta-a-ponta-sem-tela"></a>

### Stage 2: End-to-end vocabulary without a panel field

Change the migration, agent API (`apps/panel/src/app/api/v1/agents/store.ts` and
`apps/panel/src/server/shapes.ts`), `call-session.ts`, `types.ts`, both engines, and shared phrase.

- Each engine test uses the existing fake server to verify the terms appear in the documented
  `customVocabulary` or `transcription.prompt` field and in the conversation instructions.
- Each engine test verifies that empty vocabulary produces an unchanged opening message.
- The API accepts an empty list and rejects an invalid term with its reason.
- The call-session test checks that the column reaches `VoiceSessionConfig`.

<a name="fatia-3-o-campo-na-tela-do-agente"></a>

### Stage 3: Agent vocabulary field

Edit `apps/panel/src/app/(app)/agents/[id]/page.tsx` and the three language dictionaries. Show
one term per line, a count out of 50, and validation errors beside the field. Briefly explain
when to add names, business names, product names, and terms that callers use. Verify that
"Melgaço" can be saved and appears after reload, and that invalid terms cannot be saved. Keep
the field visible outside **Advanced** and describe it as a hint without promising recognition.

<a name="fatia-4-medida-contra-o-provedor-depende-do-pedido-de-decisão"></a>

### Stage 4: Provider measurement after the spending decision

Add a manual script under `scripts/`, outside CI:

1. Generate difficult names and terms such as "Rafael Melgaço", "DeskVoice", and
   "Itaquaquecetuba" with the provider's synthetic voice. Use no human speech.
2. Send each clip through the actual channel format, with the 8 kHz bridge and μ-law for OpenAI.
3. Open one session per engine with and without vocabulary. Ask the agent to repeat the name.
4. Save the parallel transcript, the agent's output transcript, and whether each got the term right.

Record date, model, number of phrases, and cost in a provider measurement section. An
improvement claim needs those results.

<a name="pedido-de-decisão"></a>

## Decision requests

Use the governance format in the DESA-10 discussion:

1. **Stage 4 spend.** Run it with an owner-supplied key and spending cap only if approved.
   Otherwise keep the cause of the reported recognition error unverified.
2. **OpenAI recognizer.** Keep `gpt-4o-mini-transcribe`, where the effect of `prompt` is
   undocumented, or switch to `gpt-4o-transcribe`, which documents the effect and may change cost.
   The default is to keep the current recognizer.

<a name="regras-de-produto"></a>

## Product rules

- Vocabulary belongs in the core because agents in every industry hear names.
- The design adds no bulk dialing capability.
- Existing installations need no action. The default empty list preserves the payload. Stage 1
  changes Gemini audio for all operators as a defect fix and says so in the release fragment.
- The feature requires no SSH, paid project feature, or telemetry.

<a name="fora-do-escopo"></a>

## Outside scope

- Changing the transcription service. The R5 pipeline can reuse `VoiceSessionConfig.vocabulary`.
- A 16 kHz bridge for WhatsApp and browser calls, which changes every transport and engine contract.
  Add a roadmap item if stage 4 demonstrates a bandwidth effect.
- Stateful resampling across chunks, including Gemini's `ponytail`.
- Shared vocabulary per organization.
- Rewriting transcripts after calls using the vocabulary.

<a name="não-medido-deste-documento"></a>

## Unverified items in this design

- No provider call established whether the reported error was in parallel transcription or the
  voice model.
- The stage 1 filter's effect on Gemini recognition was unmeasured.
- Provider term counts and input size limits for `customVocabulary` and `prompt` were
  unpublished. The 50-term, 60-character thresholds come from this design.
- The Live API's real acceptance of `customVocabulary` was unverified at design time.
- The effect of `prompt` on `gpt-4o-mini-transcribe` was unverified.
- The effect of terms in conversation instructions was unverified.
- The assertion that a separate recognizer supplies the parallel transcript came from code,
  through the separately declared OpenAI model and Gemini configuration. The design did not
  verify it against a provider page.
