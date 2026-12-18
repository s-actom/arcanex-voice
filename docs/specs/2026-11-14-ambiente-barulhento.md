<a name="ambiente-barulhento-o-ruído-não-cala-nem-interrompe-o-agente"></a>

# Noisy environments: prevent silence and false interruptions

> November roadmap item R11 (DESA-24). Architect's design, November 14, 2026. Shares the audio path
> with recognition improvements (#160, R3) and transcription (R12). See Dependencies for the
> overlap.
>
> **Status as of November 17.** Most parts shipped on `main`. Part 1 (caller speech signal and
> silence guard) is in #192, with follow-up tests in #214. Part 2 (end-to-end setting before the
> panel) is in #200. Part 3 (panel control) is in #202 with changes in #241 and #242. Parts 4 and 4b
> (local suppression measurements) are in #256 and #294. The enablement part was dropped, as
> explained under Part 4b measurement and decision. Part 5 added the benchmark script in #301
> without paid runs. Part 6 added Gemini Live Noisy mode in #403, release 0.32.0. Still outstanding:
> part 5 with audio against real providers (requested November 17, Gemini first), the provider
> measurement table, and adjustments to guard timings and Noisy parameters based on those results.
> Improvement remains unmeasured.

<a name="problema"></a>

## Problem

The project owner described the failed November 13 call as follows: "a pessoa respondeu, só que no
ambiente está tendo uma obra, tem pessoas falando, e aí ela acha que não responde enquanto não
acabar o barulho. […] a pessoa que está conversando com a inteligência artificial tem a sensação
de que ela está calada, ignorando ela".

This violates antipattern 15 by leaving callers in silence. Two defects share the cause.

1. **Silence.** The provider's speech detector does not see a turn end while the noise continues, so
   the agent waits.
2. **False interruption.** Noise, music, or a short acknowledgment can look like new speech and stop
   the agent mid-sentence.

<a name="o-que-o-código-faz-hoje-lido-em-originmain-9670784-1411"></a>

### Existing code (reviewed on November 14 at `origin/main` `9670784`)

- `openai-realtime.ts` opens sessions with
  `turn_detection: { type: "server_vad", create_response: true, interrupt_response: true }`, no
  additional parameters, and no noise reduction. `input_audio_buffer.speech_started` becomes
  `interrupted`. `speech_stopped` is not read.
- `gemini-live.ts` supplies no `realtimeInputConfig` and uses provider defaults. It reads
  `serverContent.interrupted` and `turnComplete` only.
- `VoiceSessionEvents` has no caller speech-start or speech-stop signal. Caller transcripts arrive
  when a turn closes. Without a new event contract, `call-session.ts` cannot tell that someone spoke
  and got no reply, so it cannot guard against silence.
- Caller audio goes straight from `transport.onAudio` to `session.sendAudio`. The engine resamples
  it, with no other processing in this path.

<a name="mecanismo-de-cada-provedor-fonte-e-data"></a>

## Provider behavior, source, and review date

Sources checked November 14, 2026. None of the following was tested against the real server (see
Unmeasured).

### Gemini Live

Source: aistudio.google.com/api-reference/live (redirected from ai.google.dev/api/live).

| Field | Documented behavior |
|---|---|
| `setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity` | `START_SENSITIVITY_HIGH` (default) detects speech onset more often. `START_SENSITIVITY_LOW` detects it less often. |
| `…endOfSpeechSensitivity` | `END_SENSITIVITY_HIGH` (default) ends speech more readily. `END_SENSITIVITY_LOW` does so less readily. |
| `…prefixPaddingMs` | Detected-speech duration required to confirm onset. A smaller value increases sensitivity and false positives. |
| `…silenceDurationMs` | Silence required to confirm the end. A larger value tolerates longer pauses and adds latency. |
| `…disabled` | Disable automatic detection and make the client send `activityStart` and `activityEnd`. |
| `setup.realtimeInputConfig.activityHandling` | `START_OF_ACTIVITY_INTERRUPTS` (default) interrupts the reply. The other option is `NO_INTERRUPTION`. |
| `realtimeInput.audioStreamEnd` | Audio stream ended (for example, the microphone was turned off). "Should only be sent when automatic activity detection is enabled". The stream reopens when audio resumes. |
| `serverContent.interimInputTranscription` | "Low latency transcription updated while the user is speaking" |
| `voiceActivity.type = ACTIVITY_START` | Described only as "Start of sentence signal". The page does not say whether it equals speech onset. |

The reference documents neither provider-side noise reduction nor semantic turn detection.

### OpenAI Realtime

Sources: developers.openai.com/api/docs/api-reference/realtime and
developers.openai.com/api/docs/guides/realtime-vad.

| Field | Documented behavior |
|---|---|
| `audio.input.noise_reduction` | `{ type: "near_field" \| "far_field", strength: 0..1 }` (`strength` defaults to 1). `null` disables it. Use `near_field` for a microphone close to the speaker's mouth. |
| `turn_detection.type = "server_vad"` | `threshold`: "A higher threshold will require louder audio to activate the model, and thus might perform better in noisy environments". Other fields include `prefix_padding_ms`, `silence_duration_ms`, and `idle_timeout_ms`. Audio with no detected speech for that timeout produces `input_audio_buffer.timeout_triggered` and a reply. |
| `turn_detection.type = "semantic_vad"` | A model estimates whether the person finished speaking. `eagerness` accepts `low`, `medium`, `high`, and `auto` (default, same as `medium`). "Less likely to interrupt the user" |
| `input_audio_buffer.speech_started` / `speech_stopped` | Detected speech start and end (`audio_start_ms`, `audio_end_ms`). |
| `conversation.item.input_audio_transcription.delta` | Incremental caller transcript |
| `input_audio_buffer.commit` | Commit buffered audio as a caller item without generating a response. With `server_vad`, the provider does this automatically. |

The guide does not state defaults for `threshold`, `prefix_padding_ms`, and `silence_duration_ms`.
Examples use 0.5, 300, and 500 without calling them defaults.

<a name="contrato"></a>

## Contract

<a name="1-sinal-de-fala-de-quem-ligou-motor"></a>

### 1. Caller speech signal from the engine

Add an event to `VoiceSessionEvents` in `packages/voice-engine/src/types.ts`.

```ts
/**
 * Signals likely caller speech from provider onset detection or a new transcript chunk. It can
 * fire several times per turn and gives no end time. The silence guard handles a missing turn end
 * when noise prevents the provider from detecting it.
 */
callerActivity(signal: { words: boolean }): void;
```

- Set `words: true` for new caller transcript text and `false` for detected onset alone.
- **OpenAI.** `input_audio_buffer.speech_started` emits `{ words: false }` in addition to the
  existing `interrupted`. `conversation.item.input_audio_transcription.delta` with nonempty text
  emits `{ words: true }`.
- **Gemini.** Nonempty text from `serverContent.interimInputTranscription` or
  `serverContent.inputTranscription` emits `{ words: true }`. Leave `voiceActivity` unused until
  measurement establishes what it means.
- **Simulated engine.** Emit `{ words: true }` when the script has the caller speak so simulated
  calls exercise the guard.

Add a method to `VoiceSession`.

```ts
/**
 * Ask the provider to close the caller's turn and respond to speech received. The silence guard
 * uses this when the provider misses the turn end.
 */
closeCallerTurn(): void;
```

- **OpenAI:** Send `input_audio_buffer.commit` followed by `response.create`.
- **Gemini.** Send `realtimeInput.audioStreamEnd`. The next audio frame reopens the stream.
- **Simulated engine.** Record the method call for tests.

<a name="2-guarda-contra-o-silêncio-appsvoice"></a>

### 2. Silence guard (`apps/voice`)

Add the pure `apps/voice/src/silence-guard.ts` module with injected `Clock` and `Schedule` and no
database or engine dependency. Connect it to session events in `call-session.ts`.

**Arm** on `callerActivity` when the agent is not speaking.

**Disarm** on agent `audio`, a `toolCall`, pending approval, farewell, or call end.

**Reset the deadline** on `callerActivity` with `words: true`. Incoming text indicates the caller is
speaking. Waiting while it arrives prevents the guard from talking over the caller.

Keep initial deadlines in one place in the module. Part 5 measures and adjusts them.

| Timeout | Initial value | Condition |
|---|---|---|
| `AFTER_WORDS_MS` | 2500 | Time after last caller text with no new text or agent reply |
| `WITHOUT_WORDS_MS` | 8000 | Speech onset without text or reply, after provider detection has seen the speech end. This covers OpenAI, whose transcript follows turn end. Count from the first turn signal, with a minimum of `AFTER_WORDS_MS` after speech ends. |
| `WHILE_SPEAKING_MS` | 20000 | Speech onset without text, with no end signal from provider detection. This bounds continuous noise. Count from the first turn signal. Repeated onset or alternating start/stop events do not reset it. |
| `AFTER_CLOSE_MS` | 4000 | Time after forced closure with no agent reply. |

**History.** Before DESA-586 (November 30), `WITHOUT_WORDS_MS` counted from the first onset without
text. In OpenAI Realtime, continuous speech longer than 8 s could close the turn and make the agent
talk over the caller (November 30 call 975b006c). The guard now receives the provider's end signal
(`callerTurnEnded` with `source: "vad"`, OpenAI's `speech_stopped`) through `callerSpeechStopped`.
When no end signal arrives, use `WHILE_SPEAKING_MS`. Providers that stream text during speech keep
the same behavior.

The guard takes these steps in order, at most once per caller turn.

1. When `AFTER_WORDS_MS`, `WITHOUT_WORDS_MS`, or `WHILE_SPEAKING_MS` expires, call
   `closeCallerTurn()`. This gives the agent a chance to respond to what it heard.
2. When `AFTER_CLOSE_MS` expires, call `say()` with a short request to repeat in the agent's
   language. Explain that the line is noisy.
3. After that request, wait for the next `callerActivity` to rearm. The guard never repeats itself
   without intervening caller speech.

Add `caller_unanswered` to `CALL_EVENT_KINDS` in `packages/core/src/types.ts` with
`{ action: "turn_closed" | "asked_to_repeat", waitedMs: number, words: boolean }`. Add a timeline
label in all three dictionaries (`apps/panel/src/i18n/*/timeline.ts`).

<a name="3-ajuste-de-ambiente-dado-motor-e-tela"></a>

### 3. Listening environment across storage, engine, and panel

- Add `agents.listening_environment text not null default 'normal'` with
  `check (listening_environment in ('normal', 'noisy'))` in a new migration.
- Add `VoiceSessionConfig.listeningEnvironment?: "normal" | "noisy"`. Read the agent column and pass
  it through in `call-session.ts`.
- With `normal` or the setting absent, keep provider opening messages byte for byte. Existing
  installations use unchanged provider settings until an operator selects Noisy.
- Initial Noisy values. Part 5 can adjust them based on measurement without changing the contract.
  - **OpenAI.** Use `noise_reduction: { type: "near_field" }` and
    `turn_detection: { type: "semantic_vad", eagerness: "auto", create_response: true, interrupt_response: true }`.
    Semantic turn detection can end a turn while noise continues, and the documentation describes
    fewer interruptions.
  - **Gemini.** Set `realtimeInputConfig.automaticActivityDetection` to
    `startOfSpeechSensitivity: "START_SENSITIVITY_LOW"` to reduce false starts,
    `endOfSpeechSensitivity: "END_SENSITIVITY_HIGH"` to end turns more readily during noise, and
    `prefixPaddingMs: 300`. Keep default `activityHandling` because `NO_INTERRUPTION` would prevent
    genuine interruptions.
  - **Simulado:** ignora.
- In the agent panel, label the field Environment and offer Normal and Noisy (construction, music,
  background talk). Briefly explain that the agent may take slightly longer to recognize that
  someone began speaking. Include all three languages and keep raw parameter values off the screen.

<a name="4-interrupção-falsa-o-que-cada-motor-faz"></a>

### 4. Handling false interruptions by engine

- **OpenAI.** The provider interrupts using `interrupt_response: true`. In Noisy, the `semantic_vad`
  and `noise_reduction` settings influence the decision. ARCANEX Voice does not hold `interrupted`: the
  caller's transcript arrives after the turn ends, so waiting for text would delay genuine
  interruptions.
- **Gemini.** In Noisy use `START_SENSITIVITY_LOW` and `prefixPaddingMs: 300`. Genuine interruptions
  remain enabled.
- Neither provider documents how it handles short spoken acknowledgments. Part 5 measures that
  behavior.

<a name="5-redução-de-ruído-antes-do-provedor"></a>

### 5. Noise suppression before the provider

Require measurement before enabling local noise suppression. Part 4 evaluates open candidates on 8
kHz audio on the VPS.

| Candidate | Why evaluate it? | What to verify |
|---|---|---|
| SpeexDSP (preprocessing and noise suppression) | Native 8 kHz and low overhead | License and Node bindings that need no compilation on the target VPS |
| RNNoise | Small neural network designed for background noise | License and 48 kHz operation, which adds two resampling steps |
| DeepFilterNet | Higher quality | License, CPU cost, and 48 kHz operation |

See Local noise suppression measurements for license checks. These candidates do not separate
another speaker's background voice. Part 4 measures how much benefit they provide with background
talk, where the expected gain is small.

A selected candidate would run in `apps/voice` before `session.sendAudio` at 8 kHz, ahead of engine
resampling added by #160 part 1.

<a name="fatias"></a>

## Implementation parts

Make each part a draft PR against `main` with a fragment in `.changes/`. Follow the listed order.
Part 3 requires part 2. Parts 4 and 5 do not gate the others.

<a name="fatia-1-sinal-de-fala-e-guarda-contra-o-silêncio"></a>

### Part 1. Caller speech signal and silence guard

`types.ts`, all three engines (`callerActivity`, `closeCallerTurn`), `silence-guard.ts` and its
test, wiring in `call-session.ts`, `caller_unanswered` in the event vocabulary, and timeline labels
in all three languages.

For a call from a construction site, the agent replies or asks for repetition no later than
`AFTER_WORDS_MS` plus `AFTER_CLOSE_MS` after the last word even if the noise continues.

Acceptance checks
- In a fake-clock `silence-guard` test, continuous activity without a turn boundary or agent audio
  triggers `closeCallerTurn` at the deadline, then `say` if the agent stays silent. This verifies
  the guard.
- Feed `{ words: true }` every second for 20 s and verify that the guard never speaks over the
  caller.
- Agent audio, tool calls, and call end disarm the guard.
- The guard acts once per turn at most and never speaks twice without caller activity in between.
- For each engine, use the existing mock server to verify provider signals become `callerActivity`
  and `closeCallerTurn` sends the documented message.
- Check that `call-session` records `caller_unanswered` with the contracted payload.
- The end-to-end simulated call still passes.

Acceptance fails if the guard speaks over the caller, repeats its request in a loop, or intervenes
during a pending tool.

Enable the guard on upgrades without configuration. State in the fragment that it addresses
antipattern 15.

<a name="fatia-2-o-ajuste-de-ambiente-de-ponta-a-ponta-sem-tela"></a>

### Part 2. End-to-end environment setting before the panel

Migration, agent API (`apps/panel/src/app/api/v1/agents/store.ts`, `apps/panel/src/server/shapes.ts`),
`call-session.ts`, `types.ts`, and both engines.

Acceptance checks
- For each engine, verify that `noisy` sends the specified opening fields, and that `normal` or the
  absent setting preserves the existing opening message.
- Verify that the API rejects values other than `normal` and `noisy`, and defaults to `normal` when
  omitted.
- Verify in `call-session` that the column reaches `VoiceSessionConfig`.

<a name="fatia-3-o-campo-na-tela-do-agente"></a>

### Part 3. Agent panel field

`apps/panel/src/app/(app)/agents/[id]/page.tsx` and all three language dictionaries.

Select Noisy, save, reload, and confirm the selection.

Acceptance fails if the setting is hidden under Advanced, presents raw numbers, or promises to
ignore all noise.

<a name="fatia-4-redução-de-ruído-local-medida-antes-de-decidir"></a>

### Part 4. Measure local noise suppression before deciding

Run a manual script under `scripts/` outside CI using generated 8 kHz audio (see Test audio). Report
the following for each candidate in section 5.
- Added delay in milliseconds and CPU use as a share of one core per call on the test VPS.
- Attenuation of noise alone in dB for each noise type.
- Loss of quiet speech alone in dB on synthetic speech without noise at −20 dB and −30 dB relative
  to peak. A loss above 1 dB fails the quiet-speech guardrail.
- License and source location for `CREDITS.md`.

Record results under Local noise suppression measurements. Enabling a candidate is separate work if
measurement passes. New dependencies, and potentially a changed `Dockerfile`, require a second
review.

<a name="fatia-4b-a-medida-que-falta-antes-de-ligar-aberta-depois-do-256"></a>

### Part 4b. Remaining enablement measurements (opened after #256)

Reuse the part 4 script under `scripts/bancada-de-voz/` outside CI, with no new repository
dependency. Evaluate RNNoise and DeepFilterNet only. SpeexDSP is excluded (see Local noise
suppression measurements).

Acceptance checks
- **Per-frame loss.** Check 20 ms frames among the quietest quarter of speech frames at −20 and −30
  dB below peak. Mean loss above 1 dB fails. Test that the check rejects a filter that zeros frames
  more than 12 dB below the strongest, which passed the whole-utterance metric.
- **Quiet speech mixed with noise.** Use the same frame-based check with construction, music, and
  background talk at 15, 5, and 0 dB. Compare to clean speech and measure only speech frames.
- **Streaming CPU.** Send one 20 ms frame at a time as the bridge does. Record mean and p99 time per
  frame and CPU usage in single-core seconds per second of audio.
- Record results in this specification with command and commit.

Acceptance fails if the measure passes a filter that cuts quiet syllables, or reports whole-audio
CPU as streaming.

Exclude integration, μ-law, real speech, and provider effects (part 5).

<a name="fatia-5-bancada-antes-e-depois-contra-os-provedores-depende-do-pedido-de-decisão"></a>

### Part 5. Before-and-after provider benchmark (requires decision)

Use a manual script under `scripts/` outside CI, for each engine in `normal` and `noisy` modes, with
and without the guard.
1. Send synthetic sentences mixed with Test audio noise through the real channel path (8 kHz from
   the bridge and μ-law for OpenAI).
2. For each sentence measure the time from the end of synthetic speech to first agent audio, and
   whether the guard acted.
3. While the agent speaks, play noise, music, and synthetic “uhum” without other speech and count
   `interrupted` events.
4. Play a long synthetic utterance (12 s) over continuous noise and verify that the guard waits for
   the utterance to finish.

Record the date, model, number of utterances, and cost in Provider measurements. Use this table to
tune guard timings and Noisy parameters. Report improvement only when it is measured.

<a name="fatia-6-o-barulhento-também-no-gemini-live-aberta-em-1711"></a>

### Part 6. Noisy mode on Gemini Live (opened November 17)

On November 17, the maintainer verified on vps-deskvoice running 0.28.0 (`gemini-live`,
`gemini-3.8-live`) that Gemini accepts Noisy settings both alone and with `customVocabulary` (#290
comment at 11:32Z). This meets the same threshold for enabling the control as OpenAI in part 3: the
session opens. Part 5 still measures effectiveness on noisy audio.

Only the panel changes in this part. The engine (`NOISY_REALTIME_INPUT` in `gemini-live.ts`) and API
have accepted `noisy` since part 2.
- Add `gemini-live` to `NOISY_PROVEN_ENGINES` in `apps/panel/src/app/(app)/agents/[id]/page.tsx`.
  Keep `simulated` and the future R5 pipeline outside that list, with the warning and Back to Normal
  action from issue #213.
- Update all three language dictionaries (`listeningEnvironmentHint`,
  `listeningEnvironmentUnproven`, and `listeningEnvironmentOnlyOpenAi`, which can be renamed) to
  mention both engines.
- Browser test `listening-environment.spec.ts` covers the selection on Gemini and one engine outside
  the allowlist.

Select Noisy on a Gemini Live agent, save, reload, and confirm the selection. For an engine outside
the list, hide the field and still warn on an agent already set to Noisy.

Acceptance fails if Gemini copy promises noise suppression without a measurement or removes the
warning for an unverified engine.

<a name="áudio-de-teste-vale-para-a-4-e-a-5"></a>

### Test audio for parts 4 and 5

- **Voice.** Synthetic TTS only. Do not use a person's speech or a call recording.
- **Construction.** Generate impact bursts and a varying drill tone.
- **Music.** Generate synthesized chords with rhythm.
- **Background talk.** Mix three or more distinct synthetic voices below the primary voice.
- **Levels.** Mix at signal-to-noise ratios of 15, 5, and 0 dB. Compute the ratios with RMS for each
  clip and record them in the results.

<a name="medida-da-redução-de-ruído"></a>

## Local noise suppression measurements

Part 4, PR #256 (commit `f0be80a`). The November 15, 2026 run used the test VPS with 4 AMD EPYC
vCPUs and CPU only, 12 sentences using Piper's synthetic `cadu` voice, and narrowband 8 kHz.
Command: `pnpm exec tsx scripts/bancada-de-voz/reducao-de-ruido.ts`. The verifier reproduced the
results on the same commit, as recorded on #256.

| Candidate | Version | Added delay | CPU use as share of one core per second of audio | Whole-utterance loss, −20 / −30 dB (worst) |
|---|---|--:|--:|--:|
| SpeexDSP | `speexdsp-ns` 0.1.2 | 20 ms | 0.05% | 0.2 / 0.2 dB |
| RNNoise | `pyrnnoise` 0.4.5 | 32 ms | 3.1% | 0.1 / 0.1 dB |
| DeepFilterNet | 0.5.6, DeepFilterNet3 | 42 ms | 3.5% (whole audio, not streaming) | 0.3 / 0.3 dB |

Latency includes the 8↔48 kHz resampling for RNNoise and DeepFilterNet (2.3 ms).

Noise attenuation in speech-free intervals, in dB averaged over sentences at 15, 5, and 0 dB
signal-to-noise ratios

| Candidate | Construction | Music | Background talk |
|---|---|---|---|
| SpeexDSP | 5.7 / 4.9 / 4.4 | 2.4 / 1.9 / 1.8 | 1.4 / 1.0 / 0.9 |
| RNNoise | 53.0 / 28.6 / 24.0 | 37.1 / 39.9 / 40.3 | 6.0 / 5.9 / 6.5 |
| DeepFilterNet | 18.6 / 25.4 / 29.5 | 19.0 / 29.6 / 30.9 | 7.8 / 7.3 / 7.5 |

Values vary by up to 4.5 dB between runs (RNNoise with construction noise at 0 dB). Treat 1 to 2 dB
between candidates as a tie.

Licenses reviewed November 15, 2026
- SpeexDSP: BSD 3-Clause (https://github.com/xiph/speexdsp). The `speexdsp-ns` binding lists Apache
  2.0 in the repository and BSD on PyPI (https://github.com/TeaPoly/speexdsp-ns-python).
- RNNoise: BSD 3-Clause including the model (https://github.com/xiph/rnnoise). The `pyrnnoise`
  binding uses Apache 2.0.
- DeepFilterNet: MIT or Apache 2.0 for code and weights (https://github.com/Rikorose/DeepFilterNet).

**Results**
- All three pass the whole-utterance check with less than 1 dB loss without noise. Strong syllables
  dominate this measurement, so it can conceal quiet speech loss. A verifier's filter that zeros
  every frame more than 12 dB below the strongest still passed at 0.15 dB. An exploratory per-frame
  check (four utterances, 20 ms frames, quietest quarter of speech frames) found mean losses of 3.3
  dB for SpeexDSP (worst 5.3), 1.25 dB for DeepFilterNet (1.5), and 0.6 dB for RNNoise (1.0), all
  without noise. The exploratory code was outside the repository and the values indicate a direction
  only.
- **Construction and music.** RNNoise and DeepFilterNet removed 18 to 53 dB. SpeexDSP removed 2 to 6
  dB.
- **Background talk.** As section 5 anticipated, gains were limited: DeepFilterNet removed 7 to 8
  dB, RNNoise 5 to 6.5 dB, and SpeexDSP about 1 dB. None separates the foreground speaker from
  background speakers during speech.

Enabling a candidate would require a separate part and dependency review after the same script
measured the following.
1. Per-frame loss on quiet syllables, with a checked-in metric and a test that rejects a filter that
   zeros quiet frames.
2. Quiet speech mixed with noise.
3. Streaming CPU, one frame at a time.

Exclude SpeexDSP based on the quiet-syllable loss and weak attenuation. Remeasure RNNoise first.

**Unmeasured here.** Noise removed while foreground speech is active, effects on recognition and
provider behavior (part 5), μ-law after suppression, resampling delay in the product (2.3 ms assumes
streaming `resample` while the current implementation treats each chunk independently), settings
beyond defaults, real speech, and voices other than `cadu`.

<a name="medida-da-fatia-4b-e-a-decisão-sobre-ligar"></a>

## Part 4b measurement and decision

Part 4b, PR #294, merged at `86910cf`. The run on `897df35` used the test VPS on November 15, 2026
at 21:23Z with 4 AMD EPYC vCPUs, CPU only with other processes running, and 12 utterances using
`cadu`. Command: `pnpm exec tsx scripts/bancada-de-voz/reducao-de-ruido.ts`. See #294 for the
complete output. `scripts/bancada-de-voz/regua-da-reducao.ts` checks loss in 20 ms frames among the
quietest quarter of speech frames. Mean loss above 1 dB fails.

| Candidate | Per frame without noise (−20 / −30 dB) | Mixed with construction, music, and background talk (15, 5, and 0 dB) | Streaming CPU use as share of one core per second of audio | Time per 20 ms frame, mean / p99 |
|---|--:|---|--:|--:|
| RNNoise (`pyrnnoise` 0.4.5) | Passes: 0.5 / 0.6 dB | **Fails all 18 cases.** Loses 3.9 to 11 dB and silences up to 1.1% of quiet frames. | 3.3% | 0.68 / 1.37 ms |
| Low-latency DeepFilterNet3 (LADSPA 0.5.6, streaming) | **Fails:** 1.8 dB / silences 0.6% | **Fails all 18 cases.** Silences up to 45% of quiet frames. | 9.3% | 3.27 / 6.80 ms |
| DeepFilterNet3 (Torch, whole audio only) | Passes: 0.8 / 0.7 dB | **Fails all 18 cases.** Silences 67% to 100% of quiet frames at −30 dB. | No streaming result | — |

Without suppression, the noise-mix control gives 0.0 dB loss in all cases. The 8→48→8 kHz resampling
control gives 0.2 dB. Neither control fails on its own.

**Decision.** Leave local suppression out of the product. None met the speech preservation threshold
under noise like the November 13 call. RNNoise lost the least speech, 4 to 11 dB on quiet frames,
four to eleven times the threshold. This would suppress quiet caller speech and fail acceptance. The
local suppression investigation is complete. For noise, use Noisy mode in OpenAI and, from part 6,
Gemini, plus the part 1 silence guard. Part 5 still measures provider behavior.

The result holds under two known limits of the metric.
- **Phase-inversion separation favors passing.** A candidate that behaves differently between the
  two mixtures can make the estimated silenced fraction too low. The reported failure is therefore a
  lower bound.
- **A gain in one frame can hide a loss in another** (board note, November 15). The mean uses raw
  per-frame loss (`perdaPorQuadroDb`, checked at `86910cf`). Clamping gains to zero using
  `max(0, p)` can only increase measured loss, so it leaves the failures in place.

A new local suppression candidate, version, or configuration would be a separate roadmap item.
Update the benchmark first.
1. Apply **`max(0, p)` per frame before averaging**. Test that gain on one frame does not let a
   filter pass when it loses speech in the next.
2. Before loading a plugin `.so`, have the script verify its SHA-256 against a value pinned in the
   repository and stop if it differs. The current script loads the `.so` through `ctypes.CDLL` first
   and prints the digest afterward (`reducao_de_ruido.py`, checked at `86910cf`).
3. If a candidate passes, add a second measurement of output speech that phase inversion cannot
   provide.

**Unmeasured here.** Real speech, voices beyond `cadu`, μ-law, nondefault settings, CPU across
concurrent calls, full DeepFilterNet3 streaming, how much phase inversion understates silenced
frames, and whether measured loss affects provider comprehension (part 5). The measurements are from
#294, reproduced by the verifier. The design author did not run them again.

<a name="onde-esta-frente-toca-as-outras"></a>

## Dependencies

| Integration point | R3 speech recognition (#160, DESA-10) | R12 transcription (DESA-25) | Coordination |
|---|---|---|---|
| `VoiceSessionConfig` in `types.ts` | Adds `vocabulary` (R3 part 2) | May add transcription fields | Independent optional fields. The later change rebases without altering the earlier fields. |
| Engine opening messages (`session.update`, `setup`) | Changes `transcription` and `inputAudioTranscription` | May change the transcription model | Both edit the same objects. Merge R3 part 2 before this work's part 2. Both test that default messages remain byte for byte. |
| `agents`, agent API, and agent page | `vocabulary` column and panel field | — | Separate migrations and adjacent settings on the same page |
| Incoming caller audio before provider processing | `resample` ships without changing images (#161). | — | If added, local suppression runs at 8 kHz before resampling. |
| Synthetic voice bench | R3 part 4 (name recognition) | Portuguese test corpus | Use one shared bench under `scripts/`. The first project creates it and later work adds cases. The noisy audio here also serves the R12 noisy-condition scenario. |
| Caller transcription | — | Transcription fidelity is this workstream's goal. | `callerActivity` is engine-independent. R5 pipeline engines or an R12 transcriber emit the same signal, keeping the guard in use. |
| Spending decision request | DESA-10 decision 1 (part 4 with owner's key) | — | Part 5 asks for the same approval. A DESA-10 decision covers both benchmarks. |

<a name="regras-de-produto"></a>

## Product rules

- **Core.** Handling noisy calls applies across industries.
- **Mass dialing.** This does not change outbound calls, limits, or do-not-call behavior.
- **Upgrade action.** The Normal provider message remains byte for byte. The guard applies to all
  agents, as noted in the release fragment. This addresses antipattern 15.
- **Operator setup.** The setting is in the panel. The separate manual benchmark adds no product
  charge, SSH requirement, or telemetry.

<a name="fora-do-escopo"></a>

## Out of scope

- Separating the caller from background speakers (source separation). No known open option meets 8
  kHz real-time requirements at VPS cost. Parts 4 and 4b showed that background speech remains the
  unresolved case (5 to 11 dB attenuation, with quiet speech also attenuated). Any further work
  needs its own roadmap item.
- Enabling local noise suppression in the product. Part 4b measured it and all candidates failed
  (see Part 4b measurement and decision).
- Replacing provider detection with ARCANEX Voice detection (`automaticActivityDetection.disabled`,
  `turn_detection: null`). That belongs to pipeline R5.
- Guard deadlines configurable from the panel. Keep constants until measurements show whether agents
  need different values.
- Diagnosis of the November 13 call. Only the project owner has the events needed to do it (see Decision
  request).

<a name="pedido-de-decisão"></a>

## Decision request

See the DESA-24 comment in `GOVERNANCE.md` format.
1. **November 13 call events.** Request text with event types and relative times only, excluding
   personal data, transcripts, and phone numbers. If nobody responds, omit the diagnosis and
   continue implementation.
2. **Owner key for part 5 with a spending cap.** Without a response, follow DESA-10 decision 1. If
   there is no decision, skip the real-provider bench and state in each PR that there is no
   before-and-after measurement.

**Status November 17.** Both requests reached their deadlines without an answer, so the defaults
applied.
- **Request 1.** Omit the November 13 diagnosis. DESA-24 objective 5 closes without it. Record the
  hypothesis that noise prevented the provider from seeing the turn end as unproven.
- **Request 2.** Follow DESA-10 decision 1, the project owner's option A from November 13 (DESA-19 batch,
  decision 2). Cap the provider benchmark at USD 5 total and receive each engine key through a
  private channel.

The part 5 run was requested on November 17, Gemini first, and awaits the operator's key. Paid calls
had not run, and the before-and-after provider comparison remains unmeasured.

<a name="não-medido-deste-documento"></a>

## Unmeasured at design time

- No provider parameter was tested against the real server. Parameter descriptions come from
  documentation read November 14.
- Whether Gemini sends `interimInputTranscription` without configuration and at what frequency.
- Whether `audioStreamEnd` causes Gemini to respond to earlier speech or just drains the buffer.
- Semantics of Gemini `voiceActivity.ACTIVITY_START`.
- Whether OpenAI sends `input_audio_transcription.delta` before turn end. The design assumed it does
  not, hence `WITHOUT_WORDS_MS`.
- OpenAI defaults for `threshold`, `prefix_padding_ms`, and `silence_duration_ms`.
- Initial guard deadlines (2.5 s, 8 s, and 4 s), which were estimates.
- Local suppression licenses, cost, and latency were later measured in part 4 (#256), under Local
  noise suppression measurements.
- Per-frame quiet speech loss under noise and streaming CPU were later measured in part 4b (#294),
  under Part 4b measurement and decision.
- What happened in the November 13 call. The design author had no access to its events.
- The November 13 call channel (trunk, WhatsApp, or browser) and engine.
