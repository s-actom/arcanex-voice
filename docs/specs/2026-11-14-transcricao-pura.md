<a name="transcrição-pura-o-agente-entende-exatamente-o-que-a-pessoa-falou"></a>

# Faithful transcription of caller speech

> November roadmap item R12 (DESA-25). Architect's design, November 14, 2026.
> The project owner on November 13: "fazer com que a inteligência artificial entenda da forma mais pura
> possível o que a pessoa falou". On computer dictation: "Eu quero essa pureza no DeskVoice."
> This design shares the audio path with recognition improvements (#160, R3, DESA-10) and Noisy mode
> (#182, R11, DESA-24). See Dependencies for the overlap.
>
> **Status as of November 17.** The benchmark and filter are on `main`. The transcriber component
> had yet to ship. Delivered: part 1 (benchmark without a new key) in #201, 1b (external providers
> and Jev in the benchmark) in #262, 1c (known answers for filter cases) in #281, part 6 (in-call
> filtering with Jev) in #349 with tests in #353 and #362, part 7a (unreported Jev usage) in #359,
> and part 7b (filter in the panel and timeline) in #395. Remaining: real Deepgram, AssemblyAI, and
> Soniox measurements (keys unavailable), and part 2 (contract and simulated transcriber) carried
> forward from #245 by #566, which lands on `main` alone and disabled. This follows the project owner's
> November 25 exception to rule 4 in "2026-11-24 — motor em pipeline entra desligado antes da tela"
> (option A). Parts 3 to 5 await the benchmark winner. Parts 8 and 9 cover Laya. The owner answered
> decision request 4 on November 18 (option A, use an image published by this repository), and the
> work in part 8 was split into 8a and 8b. This design includes changes made while delivering the
> parts.

<a name="problema"></a>

## Problem

The voice engine provider chooses the recognizer for caller speech (`gpt-4o-mini-transcribe` in
OpenAI Realtime and `inputAudioTranscription` in Gemini Live). Input goes through the 8 kHz bridge
(`apps/voice/src/transport.ts`, `SAMPLE_RATE = 8000`). Recognition quality for Brazilian Portuguese,
proper names, accents, atypical speech, and noisy backgrounds was unmeasured. The accuracy lost when
converting wideband input from WhatsApp and browser calls to 8 kHz was also unmeasured.

The motivating case was a deaf user with impaired speech that the AI could not transcribe.

Deliver the three parts in this order.

1. Benchmark transcribers before replacing the current one.
2. Add a streaming transcription component in `packages/voice-engine` using the benchmark winner for
   the pipeline engine (R5, DESA-13).
3. Run Jev and Laya alongside partial transcription to classify text. They return a choice, score,
   or yes/no. Their task is to keep the transcript faithful to the caller's speech.

<a name="o-que-o-código-faz-hoje-lido-em-originmain-28fc22b-1411"></a>

## Existing implementation (reviewed November 14 at `origin/main` `28fc22b`)

- `VoiceSessionEvents.transcript` returns caller text only when a turn closes. The contract has no
  partial text. DESA-24 part 1 (DESA-26) adds `callerActivity` as a signal that text arrived without
  including the text.
- Caller audio goes from `transport.onAudio` to `session.sendAudio` in PCM16 mono at 8 kHz. There is
  no path that copies audio to a second consumer.
- `RecordingTranscriber` (`packages/voice-engine/src/types.ts`, `transcription.ts`) transcribes
  recordings after calls through the agent's engine. The pipeline component could serve that later
  (see Out of scope).
- DeskVoice has no decision-model calls at this revision.

<a name="parte-1-a-medida"></a>

## Part 1. Benchmark

<a name="o-conjunto-de-teste"></a>

### Test corpus

Version a text-only manifest at `scripts/bancada-de-voz/conjunto/pt-br.json` with each sentence,
target terms, and case labels. Generate test audio at benchmark time in a temporary directory
outside the repository. Keep audio out of version control.

| Case | Example synthetic sentences | Measure |
|---|---|---|
| Proper names | "Aqui é o João Silva", "Falo com a Doutora Iracema Tupinambá?" | Exact name spelling |
| Companies and products | "Sou cliente da DeskVoice", "comprei pela Magazine Ipiranga" | Exact term match |
| Numbers | "meu CPF termina em quatro sete dois", "o pedido é o 10.348", "às três e quinze" | Normalized number match |
| Places | "moro em Itaquaquecetuba", "a entrega é em Mossoró" | Exact term match |
| Voice | Same sentences in different synthetic voices | Word error rate by voice |
| Background noise | Same sentences over construction, music, and background talk at 15, 5, and 0 dB | Word error rate by level |
| Atypical speech | See below | Evaluate only with a suitable corpus. |

- Use synthetic speech. Prefer open TTS that runs on the VPS without a key. In part 1, select a
  candidate and review each voice license before use. Otherwise use TTS from an already approved
  provider under the USD 5 cap from DESA-19 decision 2 (DESA-10). Do not use real voices without
  consent or call recordings.
- **Noise.** Reuse the DESA-24 Test audio generator for synthetic construction, music, and
  background talk. Calculate RMS-based signal-to-noise ratios and report them with the results. Use
  one bench across the three workstreams (see Dependencies).
- Synthetic speech cannot test actual atypical speech; applying an effect such as slowing or
  smearing consonants would measure the effect. In part 1, look for an open dataset with licensing
  for this use and documented participant consent. Prefer Portuguese and state the language if using
  another. If no suitable corpus is found, report atypical speech as unmeasured and keep the
  limitations below.

<a name="as-métricas"></a>

### Metrics

Report by service, line quality, and case.

- **Word error rate (WER).** Normalize to lowercase, remove punctuation, and treat digit and word
  forms of numbers alike. Keep normalization in one benchmark file and record the rule in the
  results.
- **Exact name recognition.** Count the share of sentences with every marked term spelled exactly,
  including diacritics. “Mendonca” is wrong for “Mendonça.” Match the expectations of computer
  dictation.
- **First partial latency.** From synthetic speech onset to first partial transcript.
- **Final transcript latency.** From the end of synthetic speech to that segment's final transcript.
  This determines conversational delay.
- **Cost.** Use provider-reported cost or published price multiplied by duration, with the price
  date.

Send audio in 20 ms frames at real-time pace. Sending a whole file at once measures throughput
rather than call latency. Run the benchmark on the test VPS and identify where the client connected
from.

<a name="linha-estreita-e-linha-larga"></a>

### Narrowband and wideband

Measure each sentence on two paths.

- **Narrowband.** Generate wideband audio, then follow the production bridge path (downsample to 8
  kHz using `resample` from `origin/main` and encode/decode μ-law for services using the OpenAI
  engine path). Send at 8 kHz, or upsample with the corrected `resample` (#161) if the service
  requires 16 kHz.
- **Wideband.** Send the same sentence at 16 kHz without using the bridge.

The WER and name-recognition differences answer item 2 of DESA-25. Part 4 describes the decision
they inform.

<a name="os-candidatos"></a>

### Candidates

Streaming transcription candidates, with documentation evidence available on November 14. Runtime
behavior was unmeasured.

| Service | Streaming price (provider page) | Vocabulary | Portuguese support | Source and date |
|---|---|---|---|---|
| OpenAI `gpt-4o-mini-transcribe` (current engine-side recognizer) | USD 0.003/min | Text `prompt` (effect unverified for this model, see #160) | Yes, current recognizer | `openai-realtime.ts`, price reviewed November 13 |
| Gemini Live `inputAudioTranscription` (current recognizer) | Included in the engine price | `customVocabulary` (documented in the reference only) | Yes, current recognizer | `gemini-live.ts`, #160, reviewed November 13 |
| Deepgram Nova-3 | USD 0.0048/min monolingual and USD 0.0058/min multilingual (promotional, previously 0.0077 and 0.0092). Vocabulary adds USD 0.0013/min. | keyterm prompting | The page says “60+ languages” without listing them. | deepgram.com/pricing, November 14, 2026 |
| AssemblyAI Universal-Streaming Multilingual | USD 0.15/h | Includes up to 100 keyterms. | The pricing page does not list Portuguese for streaming. | assemblyai.com/pricing, November 14, 2026 |
| AssemblyAI Universal-3.6 Pro Realtime | USD 0.45/h | Includes up to 100 keyterms, changeable midstream. | Same listing gap | assemblyai.com/pricing, November 14, 2026 |
| Soniox `stt-rt-v6` | USD 0.12/h | Text context billed at USD 4 per million tokens. | The page says “60+ languages” without listing them. | soniox.com/pricing, November 14, 2026 |
| ElevenLabs Scribe (real-time) | Not checked against the provider page | Keyterms (secondary source) | Unverified | — |
| Speechmatics, Google Cloud STT, Azure Speech, AWS Transcribe | Unverified | Each advertises vocabulary lists. | Unverified | — |
| Open transcriber on the VPS (CPU Whisper family, e.g. `whisper.cpp`) | CPU cost only, without per-minute charges. | Initial prompt | Yes, per project documentation, unverified. | — |

Interpretation of the table

- These are prices published on the review date. Recheck dated prices before each part 1 run,
  because promotions can change.
- The external candidates' pricing pages do not confirm Portuguese for streaming. Part 1 checks
  language documentation before spending.
- Whisper models do not implement streaming natively. On the 4-vCPU, CPU-only test VPS, an open
  option is unlikely to meet the latency target. Measure it because it needs no provider key or
  external data transfer.

<a name="o-que-a-medida-decide"></a>

### How the benchmark selects a winner

Use narrowband results, which represent trunks.

1. Choose the highest exact name accuracy with vocabulary.
2. Require p95 final transcript latency below the pipeline's transcription budget. DESA-13 defines
   the budget. Until then use 700 ms as the design target. It is an estimate of the share left for
   recognition in a 1.5 s end-of-speech to first-response-syllable budget after reasoning and
   synthesis.

Under five percentage points difference in exact name accuracy, prefer lower WER at 5 dB
signal-to-noise ratio, then lower price. Record the service, WER, exact names, partial and final
latencies, and dated price here and justify the choice. Start provider integration only after
recording the results.

<a name="medida"></a>

## Measurements

> Round 1 for part 1 ([#201](https://github.com/DeskLabs-OpenSource/DeskVoice/pull/201), merged at
> `115d2e5`). This is an English rendering of the original PR evidence. The round's unmeasured items
> appear at the end.

**Run:** November 14, 2026, 11:01Z to 11:52Z, the third measurement after the first rejection, at
`ce4c102` on a test VPS (four AMD EPYC vCPUs, CPU only). Command
`medir.ts --teto-usd 0 --decisor laya`, normalization `pt-br-v1`, total spend USD 0.00 of USD 0.

- **Corpus.** 24 invented sentences produced 87 sentence, voice, and noise cases. Cases included 15
  names, 8 businesses, 8 places, 8 numbers, and 3 general items. The voice subset had 6 per voice
  for four Piper voices. Noise had 5 examples per type and level (construction, music, background
  talk at 15, 5, and 0 dB, with measured ratios matching targets).
- **Model.** `faster-whisper small int8`, final beam size 5, turn end by Silero VAD (500 ms). Supply
  26 vocabulary terms as `initial_prompt`.
- **Pacing (100 ms limit).** Zero of 348 items exceeded the limit. Worst delays were 20 ms over a
  whole send, 46 ms for a chunk, and 9 ms waiting for the final. Flag and exclude off-pace items
  from latency and missing-final metrics.

| CPU Whisper (all 87) | Line | Vocabulary | WER | Exact names (75 sentences) | Partial p50/p95 (ms) | Final p50/p95 (ms) | No final transcript | Off pace |
|---|---|---|---:|---:|---:|---:|---:|---:|
| whisper-local | Narrowband | With | 26.1 % | 68.0 % | 1913 / 5787 | 2425 / 4311 | 16 | 0 |
| whisper-local | Narrowband | Without | 37.1 % | 25.3 % | 1776 / 2776 | 2109 / 3775 | 15 | 0 |
| whisper-local | Wideband | With | 26.9 % | 72.0 % | 1854 / 6484 | 2345 / 4429 | 18 | 0 |
| whisper-local | Wideband | Without | 40.4 % | 25.3 % | 1770 / 5699 | 2183 / 4126 | 15 | 0 |

Vocabulary reduced WER on names from about 25% to 9.4% on both lines and raised exact name accuracy
from 13–20% to 80%. Numbers were 100% correct with and without vocabulary. Narrowband and wideband
tied in the aggregate. The benchmark produces the detailed table by voice, noise, and sentence type
for the task record.

**Laya** (`convaiinnovations/laya` multilingual, package 0.4.31, CPU, 9.6 s load and 2.3 GB peak
memory)

| Concurrent calls | Runs | 3 questions p50/p95 (ms) | 1 question p50/p95 (ms) | CPU cores used |
|---:|---:|---:|---:|---:|
| 1 | 24 | 266 / 405 | 104 / 180 | 2.39 |
| 3 | 72 | 693 / 1114 | 290 / 465 | 2.69 |

How to interpret these results

- **Background talk produced 100% WER at all levels, including 15 dB.** With continuous background
  speech, VAD did not find 500 ms of silence. The turn never closed and 15 items per line had no
  final transcript. This measures turn closure under background speech rather than recognizer
  accuracy. Track this finding in Noisy mode (DESA-24).
- **The 26 s outlier from round 2** (`numero-02`, jeff voice, narrowband with vocabulary). In round
  3 both partial and final latency were 1.9 s. Pacing was 18 ms late over 6.4 s of sent audio
  (204,880 bytes), and the sentence was correct. The verifier suspected that competing VPS work
  caused off-pace delivery during round 2. That remains unproven because round 2 did not track send
  delay. The bench now records it and counts off-pace cases separately from latency.
- The voice results compare four synthetic voices. They do not measure regional accents.

<a name="o-que-a-rodada-1-decide-leitura-do-arquiteto-1411"></a>

### Architect's interpretation of round 1 (November 14)

- **No winner.** CPU Whisper was the only measured candidate. Its final p95 was 3.8 to 4.4 s, above
  the 700 ms target. OpenAI, Gemini, and external services needed a key under DESA-10 and decision
  1, and were unmeasured. Wait for a qualifying candidate before part 3. The contract and simulator
  (part 2) and filter (part 6) can proceed independently.
- **Vocabulary.** With the same engine, exact name accuracy rose from 25% to 68–72%. Include the
  DESA-10 vocabulary in the first transcriber implementation.
- **8 kHz bridge.** With Whisper, wideband gained fewer than five percentage points (+4 for names
  with vocabulary, and a 0.8-point worse WER). Part 4 applies its rule to the winner, so the
  decision remains open.
- **Laya.** Three questions fit the target at one concurrent call (p95 405 ms) and miss at three
  calls (p95 1,114 ms), with use near 2.7 of the VPS's 4 cores. Under part 3's rule, a late decision
  becomes an observation and does not delay a reply. At three concurrent calls it would often be
  late. Consider this in decision 3 on product use along with accuracy from part 6.
- Track VAD turn-closure failures under background talk in DESA-24 (R11).

<a name="rodada-2-os-externos-e-o-jev-fatia-1b"></a>

### Round 2. External transcribers and Jev (part 1b)

> From part 1b ([#262](https://github.com/DeskLabs-OpenSource/DeskVoice/pull/262), merged at
> `4377efb`). The original figures are in the PR body.

**Runs:** November 15, 2026 at 15:05Z (`63b48d5`) and 16:02Z (`4c1f6f7`), on the same VPS with
`--teto-usd 1 --servicos deepgram,assemblyai,soniox --decisor jev`. Sent synthetic text for 24
sentences, without call data or audio. Spend was about USD 0.012 of USD 1, all for Jev. No key
appeared in output or stderr.

| Service | WER | Exact names | Partial / final latency | Price (November 15, 2026) |
|---|---|---|---|---|
| Deepgram Nova-3 | Unmeasured, key unavailable | — | — | USD 0.0048/min plus USD 0.0013/min for keyterm support |
| AssemblyAI Universal-Streaming | Unmeasured, key unavailable | — | — | USD 0.15 per session hour |
| Soniox stt-rt-v6 | Unmeasured, key unavailable | — | — | USD 0.12/h (the pricing page does not say whether it counts audio or session time) |

The November 15 language-documentation review confirmed Portuguese support in streaming for all
three. See #262.

**Jev** (`jev-latest` resolved to `jev-1.14.0`, USD 0.042 per million input tokens)

| Run | Concurrent calls | Runs | 3 questions p50/p95 (ms) | 1 question p50/p95 (ms) | Readability accuracy | Mean background score | Mean completion score | Failures |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 15:05Z | 1 | 24 | 176 / 228 | 177 / 209 | 24/24 | 0.88 | 0.76 | 0 |
| 15:05Z | 3 | 72 | 178 / 234 | 178 / 215 | 72/72 | 0.87 | 0.75 | 0 |
| 16:02Z | 1 | 24 | 181 / 210 | 186 / 229 | 24/24 | 0.88 | 0.75 | 0 |
| 16:02Z | 3 | 72 | 187 / 235 | 184 / 230 | 72/72 | 0.87 | 0.75 | 0 |

<a name="o-que-a-rodada-2-decide-leitura-do-arquiteto-1511"></a>

### Architect's interpretation of round 2 (November 15)

- **Still no transcription winner.** No candidate capable of meeting 700 ms was measured. Part 3
  still needs either an external-provider run with vaulted keys or a test of the current recognizer
  using the DESA-10 key.
- **Filter latency.** Jev is comfortably under the target (210–235 ms p95 with one to three calls
  from the VPS to the US). Laya passes at one call (405 ms p95) and misses at three (1,114 ms p95).
  Jev is faster, while Laya keeps text on the VPS.
- **No accuracy conclusion yet.** The 100% reading result used input that already had the right
  wording. The meaningful case is a recognition error such as "meu dom" for "Mendonça", which was
  unmeasured. Background and completion labels were undefined for the corpus. Averages of 0.87 and
  0.75 on phrases that were all complete and from the caller give scores, not accuracy.
- Run part 1c before 6 and decision 3. Add expected answers and misrecognized readings, then run
  both Jev and Laya on the same corpus.

<a name="rodada-3-o-filtro-com-resposta-esperada-fatia-1c"></a>

### Round 3. Filter cases with expected answers (part 1c)

> From part 1c ([#281](https://github.com/DeskLabs-OpenSource/DeskVoice/pull/281), at `ce63acf`,
> approved by the verifier and not yet merged at the time). Figures are from the PR body.

**November 15, 2026 run** on the same VPS (4 AMD EPYC 9J45 vCPUs). Use synthetic text only: 86
examples with expected answers. Reading: 38, including 10 unchanged. Background: 12 caller and 12
background turns. Completion: 12 complete and 12 mid-thought pauses. Both models receive identical
requests. Measure accuracy at a 0.5 yes threshold, while part 6 uses a 0.8 threshold. Jev cost about
USD 0.014 in this part and about USD 0.026 cumulatively out of USD 1. No key appeared in output or
stderr.

Accuracy at one concurrent call (three-question run / single question) and p95 of the full run

| Model | Reading | Background | Completion | Caller speech flagged as background at ≥ 0.8 | Incorrect reading suggestion at ≥ 0.8 | Full run p95, 1 / 3 concurrent calls (ms) |
|---|---:|---:|---:|---:|---:|---:|
| Laya (CPU, VPS) | 20/38 (53 %) / 53 % | 12/24 (50 %) / 50 % | 13/24 (54 %) / 54 % | **7 of 12** | 2 of 38 | 496 / 1345 |
| Jev (API, US) | 29/38 (76 %) / 30/38 (79 %) | 17/24 (71 %) / 71 % | 24/24 (100 %) / 100 % | **0 of 12** | 0 of 38 | 218 / 215 |

Three concurrent calls did not materially change accuracy (Laya 53/50/54%, Jev 74%, 68–71%, 100%) or
counts above threshold (Laya flagged 21 of 36 caller turns as background, Jev 0 of 36). Laya uses
2.07 cores with one call, 2.85 with three, and 2.3 GB of memory. See #281 for full tables, including
p50 and single-question results.

The verifier reproduced the Laya results (background 12/24, with 7 of 12 above 0.8). Sending the
request in English had the same result, which pointed to model behavior rather than integration.

<a name="o-que-a-rodada-3-decide-leitura-do-arquiteto-1511"></a>

### Architect's interpretation of round 3 (November 15)

- **Laya did not meet the filter standard.** Accuracy was close to chance on all three questions. It
  labeled 7 of 12 caller turns as background above the threshold, the design's most important
  failure. Even though a filter cannot remove text, it would attach a misleading background label to
  most real caller turns in that set. The architect recommended B for decision 3: keep Laya in the
  benchmark only. The project owner owns that decision in the lead's batch.
- **Jev passed completion detection** (100%, p95 below 250 ms). At the 0.8 threshold, it marked no
  caller turns as background and suggested no wrong name replacements. It sometimes missed
  background or a possible correction. That conservative behavior fits the rule that all speech is
  preserved.
- Part 6 can start with Jev for real calls and simulated decisions in tests. Part 7 can offer None
  and Jev. Offering Laya depends on decision 3.
- Part 6 inherits two review points from #281. Test the inclusive threshold of 0.8 (`>` compared
  with `>=`). Also split the 76–79% reading result by case type to distinguish missed corrections
  from changes suggested below the threshold.
- The filter results do not choose a transcriber. Part 3 still awaits external-provider
  measurements.

**November 16 decision.** The project owner chose to offer Laya as an optional component, off by default and
never the default filter, with the round 3 results visible in the panel. See Laya deployment and
parts 8 and 9.

<a name="parte-2-a-peça-de-transcrição-em-streaming"></a>

## Part 2. Streaming transcriber

<a name="contrato"></a>

### Contract

In `packages/voice-engine/src/types.ts`

```ts
/** Caller speech transcript segment, emitted while the caller speaks. */
export interface TranscriptPiece {
  /** Segment text. Partial text may change with the next event. */
  text: string;
  /** True when the provider will no longer revise this segment. */
  final: boolean;
  /**
   * Alternative readings, in descending probability if the provider returns them. The filter
   * in Part 3 can use them to suggest a reading. Otherwise the list is empty.
   */
  alternatives: readonly string[];
  /** Provider-reported milliseconds from stream start. Omit when unavailable. */
  startMs?: number;
  endMs?: number;
}

export interface StreamingTranscriptionEvents {
  piece(piece: TranscriptPiece): void;
  /** Incremental usage, as in `VoiceSessionEvents.usage`. */
  usage(usage: Usage): void;
  /** A fatal error is followed by `closed`. */
  error(error: Error): void;
  closed(reason: string): void;
}

export interface StreamingTranscription {
  on<K extends keyof StreamingTranscriptionEvents>(event: K, handler: StreamingTranscriptionEvents[K]): void;
  /** Caller audio, PCM16 mono at 8 kHz, as received by the voice engine. */
  sendAudio(pcm16_8k: Buffer): void;
  close(): Promise<void>;
}

export interface StreamingTranscriber {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  pricing: EnginePricing;
  /** True when no key is required, as with a simulator or local implementation. */
  keyless?: boolean;
  /** Maximum vocabulary terms accepted. Use only the first N. */
  maxVocabulary: number;
  connect(config: { language: string; vocabulary: readonly string[] }, apiKey: string, options?: ConnectOptions): Promise<StreamingTranscription>;
  checkKey?(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
}
```

- Use one file per provider under `packages/voice-engine/src/transcribers/` and discover files by
  directory, as with engines (convention 2).
- Reuse the DESA-10 vocabulary (`agents.vocabulary` and `VoiceSessionConfig.vocabulary`) without a
  new column.
- Resample for the provider inside its own file using corrected `resample` (#161), like the voice
  engines.
- Add a keyless `transcribers/simulated.ts` with scripted segments and injected time for tests and
  simulated calls.
- Validate every provider response with zod (convention 16) and encrypt the provider key as with
  engines (convention 12).

<a name="duas-conexões"></a>

### Transcriber input and consumers

- `call-session.ts` sends the caller's audio frames to both the transcriber and the voice engine.
- Consumers
  - In the pipeline engine (DESA-13), the brain reads the final transcript as its input.
  - In direct engines, the timeline (Part 4) and filter (Part 3) read the transcript.
  - In either case use DESA-24's `callerActivity({ words: true })` on new partial text. This gives
    the silence guard text during an OpenAI turn, which previously had no transcript until after
    turn end.

<a name="falha"></a>

### Failure

- If the service is unreachable, rejects the key, or times out opening, keep direct-engine calls
  running without the transcriber and record the failure. DESA-13 defines pipeline handling,
  including spoken feedback when transcription fails.
- Add `transcriber_failed` to `CALL_EVENT_KINDS` with
  `{ transcriber: string, reason: KeyCheckResult | "closed" }` and timeline copy in all three
  dictionaries. Omit provider text.

<a name="custo"></a>

### Cost

Charge each segment's `usage` at the component price under the call ceiling. On direct engines, add
it to the existing engine cost. This is why it starts disabled.

<a name="parte-3-jev-e-laya-como-filtro-onde-há-texto"></a>

## Part 3. Text filters using Jev and Laya

<a name="o-que-eles-são-e-o-que-não-são"></a>

### Decision-model capabilities

The source was DeskcommCRM's `docs/research/2026-09-19-jev-system-one-no-deskcomm.md` and provider
pages referenced there. Jev claims originate with the provider. DeskcommCRM had not measured its
real API before the report.

- **Jev (TypeSafe AI).** Closed API at `POST https://api.typesafe.ai/v1/systemone` with
  `Authorization: Bearer`, `model: "jev-latest"`, and a body containing `state` and `questions`.
  `choice` selects from up to 255 options and reports each probability, `score` grades on 2 to 10
  levels, and `noul` gives a yes/no score from 0 to 1. The early-access provider claimed 70–500 ms
  end-to-end and USD 0.042 per million input tokens, with free output. #349 recorded
  `processingLocation: undeclared` because country was unverified. Part 7 names a country in the
  warning only when a source supports it.
- **Laya (Convai Innovations).** Secondary sources systemonemodels.org, laya.studio, and
  innfactory.ai (reviewed November 14, 2026) describe Apache 2.0 weights, a ModernBERT encoder with
  the same three primitives, and a multilingual checkpoint. The provider claims 32.8 ms per question
  on a T4 GPU. The test VPS has 4 vCPUs, 7 GB of RAM, and no GPU. The design author did not read the
  Hugging Face model card.
- Laya's reported accuracy was disputed. DESA-25 cites an independent comparison of 0.59 for Laya
  and 0.97 for Jev. On November 14 the board identified two blogs found on November 13:
  flowtivity.ai/blog/laya-open-source-jev-alternative and wilsonwu.me/blog/2026/jev-vs-laya (the
  latter used an M4 Pro Mac mini). Their methods were unverified by the project. Part 6 uses project
  measurement.
- Both models receive transcribed text and whatever else is provided in `state`. They cannot
  classify the original audio.

<a name="as-três-perguntas"></a>

### Three classification questions

Ask about each new partial segment while the caller continues speaking so an answer may be ready at
turn end.

| Question | Primitive | `state` | Purpose |
|---|---|---|---|
| Is the speech from the caller or the background? | `noul` | The agent's last turns and the new segment | Mark text unrelated to the agent's previous speech, such as television or another person. |
| Did the caller finish a thought or pause? | `noul` | The full current segment | Signal to the DESA-24 guard and pipeline that they can respond. |
| Which reading best matches what was said? | `choice` | The segment, its transcriber `alternatives`, and similar vocabulary terms | Suggest “Mendonça” for “meu dom” when that name appears in the vocabulary. |

The background question is the highest risk. With text only, unrelated speech can be a caller
changing topics. Use the rule below.

<a name="a-regra-que-impede-o-fracasso"></a>

### Preserve caller speech

Never remove speech on a Jev or Laya decision. Send all segments to the reasoning engine and
timeline.

- **Background.** Attach a possible background label and confidence, for example 0.82. Keep the text
  visible in the timeline and let the reasoning model decide whether to reply. Caller speech remains
  present even when classified as background.
- **Completion.** A high-confidence finished-thought decision may shorten the DESA-24 guard
  deadline. It cannot extend it.
- **Likely reading.** Preserve original transcript text. On November 16 the project owner said "o filtro só
  marca e sugere". A vocabulary choice at confidence **≥ 0.8** (round 3 threshold) becomes a
  suggestion on that segment, for example “likely reading: Mendonça, 0.91”. Show the original and
  suggested reading to the brain and timeline. Below threshold, attach nothing.

<a name="a-regra-que-impede-o-atraso"></a>

### Do not delay replies

Read the latest decision already available. If it arrives after the consumer needed it, record an
observation in the timeline without changing behavior. Measure how often decisions arrive in time.

Limit each request to 1 s. Cancel timed-out requests and count them as late.

<a name="o-que-muda-em-cada-motor"></a>

### Behavior by engine

- **Pipeline (DESA-13).** Provide the three annotations as brain context before the reply.
  Completion also informs reply timing.
- **Direct engines (Gemini Live and OpenAI Realtime).** They listen to audio and continue without
  filter context mid-turn. Send decisions to the timeline and save reading annotations alongside the
  transcript. DESA-14 (live analysts) owns the shared mechanism for adding model context during a
  conversation.

<a name="de-onde-vem-o-texto-1611"></a>

### Text sources (November 16)

Read caller text from the source available on the call.

- With a selected transcriber (parts 2 to 4), read its partial and final segments.
- Without one, use the direct engine's final `transcript` event from `VoiceSessionEvents` with
  `speaker: "user"`. This already uses side-channel speech recognition on `main`.

Part 6 can start from `main` using `transcript` before #245 or the transcription winner. With final
text only, completion arrives after the turn and becomes a timeline observation. Direct engines
already decide response timing from audio. Partial text makes completion useful to the DESA-24 guard
and DESA-13 pipeline. Background and reading annotations work from part 6 in the timeline and stored
transcript.

<a name="contrato-1"></a>

### Contract

In `packages/voice-engine/src/types.ts`

```ts
export type DecisionQuestion =
  | { kind: "noul"; instruction: string; criteria?: { true: string; false: string } }
  | { kind: "choice"; instruction: string; options: Record<string, string> }
  | { kind: "score"; instruction: string; levels: readonly [string, string, ...string[]] };

export type DecisionAnswer =
  | { kind: "noul"; value: number }
  | { kind: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | { kind: "score"; score: number; probabilities: Record<string, number>; confidence: number };

export type DecideResult = { model: string; usage: Usage; costCents: number; latencyMs: number } & (
  | { ok: true; answers: Record<string, DecisionAnswer> }
  | { ok: false; failure: ClassifyFailure | "late"; status: number | null }
);

export interface DecisionModel {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  pricing: EnginePricing;
  keyless?: boolean;
  /** Ask all questions in one pass. Report failures in the result without throwing. */
  decide(apiKey: string, input: { state: string; questions: Record<string, DecisionQuestion> }, options?: ClassifyOptions): Promise<DecideResult>;
  checkKey?(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
}
```

- Use one implementation file per model in `packages/voice-engine/src/deciders/`: `jev.ts`,
  `laya.ts`, and `simulated.ts`. Use a POST request without a provider SDK.
- Keep model names in their own implementation files. Expose a decision model setting in the panel
  with both providers as options, as in DESA-14.
- Live analysts (DESA-14) reuse this component. They call `decide` with their own engagement and
  objection questions.
- Put caller text in `state` as data. Questions remain fixed in code. Caller phrasing can influence
  answers without changing those questions, so a filter decision never removes speech.

<a name="onde-o-laya-roda-decisão-3-1611"></a>

### Laya deployment (decision 3, November 16)

The project owner chose an optional Laya component, off by default and never the default filter. Follow WAHA
and WaCalls, as reviewed in `deploy/docker-compose.yml` and `install/agent.sh` on `origin/main` at
`676b0b7`.

- Add the service under the `laya` Compose profile without starting or pulling it by default. Keep
  it internal without a published port. The original design used a digest-pinned image (`@sha256:`)
  with Hugging Face weights embedded at a fixed, digest-verified revision, with no runtime download.
  Apply `mem_limit` and `cpus` to preserve resources for call audio. Round 3 measured 2.07 cores
  with one call and 2.85 with three on a four-core VPS. The image tag approach was revised below.
- Let the installer agent in `install/agent.sh` start and stop the service with `DESKVOICE_LAYA=on`
  in `deploy/.env`, following `DESKVOICE_WHATSAPP`. The panel stores desired state from an owner or
  administrator. On each pass, if enabled and missing, pull and start only this service. If
  disabled, stop and remove the container. Check free disk and memory before pulling and report the
  reason in the panel (`no_disk` or insufficient memory), as for WAHA. Enable from the panel without
  SSH.
- Add an installer prompt that says local filtering uses about 2.3 GB of memory and defaults to No.
  Use `DESKVOICE_LAYA` for `--yes` installs. An affirmative choice writes the same local flag and
  panel desired state and appears in Settings.
- Upgrades never enable Laya. Without the flag, `update.sh` does not pull the image and Compose does
  not start it. The panel shows the new option disabled.
- As required by `agent.sh`, the prior version's installer agent runs during upgrade. It ignores
  `laya` and reads `update`, `whatsapp`, and `whatsappCalls` only. The new agent appends `laya=` to
  its response line. Test parsing both the old line without `laya=` and the new one.
- The voice process calls Laya by internal HTTP via `deciders/laya.ts` (`keyless: true`, local
  `processingLocation`). An unavailable service yields `ok: false`, and the call continues without
  waiting for the filter.
- Ship `docs/guides/laya.md` in all three languages and link it from the panel. Explain the
  component, round 3 accuracy, memory and CPU cost, installer and panel setup, and disabling it.
- Show the measured limitation next to the option. On November 15, 2026 the bench found near-chance
  results on three questions and 7 of 12 caller turns marked as background. Laya adds suggestions
  without deleting speech. Update those figures if a new round changes them.

Laya is a fourth project image, requiring a `publish-image.yml` change. The owner controls workflow
changes and selected option A for request 4 on November 18 (see November 18 owner decisions).

**November 18 correction, reviewed in `publish-image.yml` and `docker-compose.yml` at `origin/main`
`7c4222d`.** The three project images use version tags in Compose
(`${DESKVOICE_IMAGE_PREFIX}/deskvoice-<nome>:${DESKVOICE_VERSION}`), driven by `deploy/images.env`
and `image_ref` in `install/_common.sh`. `verify-public` checks both architectures before release.
Compose pins third-party images (WAHA, WaCalls, Asterisk, Caddy, Postgres) by digest. As a project
image, `deskvoice-laya` uses the same release tag pattern. Pin the embedded Hugging Face weights and
Dockerfile base images by digest.

<a name="custo-e-consentimento-1611"></a>

### Cost and consent (November 16)

- The project owner approved Jev in real calls on November 16 under these conditions.
  - Keep it off by default and configure it per organization in `calls.decision_model` in
    `settings`, following `calls.transcription_enabled`. The operator supplies a key stored as a
    secret for the organization.
  - Require confirmation naming TypeSafe and stating what leaves the server. #395 added the filter
    notice “O texto da ligação vai para a TypeSafe.” #396 uses “O texto do que a pessoa fala na
    ligação vai para a TypeSafe.” for the analyst. Name a processing country only with a dated
    provider source. Otherwise say it is undisclosed without assuming US processing (#349 review,
    November 16). Store who confirmed and when. #395 adds a privacy log receipt that persists after
    disabling the filter.
  - Review the TypeSafe data retention policy before delivering part 7 and record its URL and review
    date in `docs/guides/filtro-de-fala.md`. If it does not exist or provides no period for retained
    text, say so in both guide and panel and return to the project owner before offering Jev.
  - Use the dated price in the model file for each request and charge it to the call. For a late
    request, network error, or malformed response, estimate based on input sent and mark the cost as
    estimated. Unknown cost does not count as zero (#349 review, November 16).
- **Laya.** No per-request fee or data leaving the VPS. Show its memory and CPU requirements.
- The filter labels segments and suggests readings. No decision from either model removes or
  replaces speech.

<a name="parte-4-as-perguntas-que-a-medida-responde"></a>

## Part 4. Decisions based on the measurements

1. **8 kHz bridge.** If the winner gains more than five percentage points of exact name accuracy or
   WER on wideband, open separate roadmap work to add wideband for WhatsApp and browser calls with
   that measurement. It changes `pcm16_8k` across transports and engines and is outside this scope.
   Otherwise keep the bridge and record why.
2. **Parallel transcription as direct-engine context.** Compare p95 final transcript latency with
   time from end of speech to first direct-engine audio from the DESA-24 part 5 benchmark. If the
   transcript arrives after the engine starts answering, it cannot inform that turn. Limit context
   to a later turn or skip it for this work. The unmeasured expectation is that audio-based direct
   engines answer before final text. Part 5 still uses the winning transcriber for the direct-engine
   timeline rather than the provider's side-channel transcript.

<a name="fala-atípica-o-que-é-possível"></a>

## Atypical speech

Research reviewed on November 14, 2026

- Secondary sources report much higher commercial ASR error for dysarthric speech, including 60% WER
  or higher versus single digits for typical speech. The figure varies by severity, and no reviewed
  source evaluated Portuguese.
- The research identified personalized models such as Google's Project Relate (an Android app that
  learns from user recordings) and Voiceitt (which advertised an API in 2023). The review found no
  public streaming API in either to transcribe another person's calls. The University of Illinois
  Speech Accessibility Project collects US English atypical speech and shares it with research
  sponsors.
- Personalized models need prior samples. DeskVoice answers first-time callers without those
  samples.
- Measure the available consented atypical-speech corpus if possible. Vocabulary helps with names.
  The filter keeps difficult speech available even with low confidence. The DESA-24 guard asks for
  repetition when the line goes quiet.
- This work does not establish that the agent can understand severe speech impairment. A text
  channel such as WhatsApp would be a separate product decision.

<a name="fatias"></a>

## Implementation parts

Open a draft PR against `main` for each part with a fragment in `.changes/`. Part 1 has no code
dependencies. For parts 2 and later, start after DESA-10 part 2 (DESA-27).

**Migration timestamps** (board, November 13, DESA-8, from the #200 review). Use the actual UTC
creation time for `db/migrations/AAAAMMDDTHHMMSS_<slug>.sql`, with `date -u +%Y%m%dT%H%M%S` at file
creation. The runner orders by filename without rejecting a future timestamp. Such a timestamp can
put a later dependent migration first and break `install.sh`. Part 4 adds a migration. Part 7 stores
settings in `settings` without one.

<a name="fatia-1-a-bancada-e-a-medida-sem-chave-nova"></a>

### Part 1. Benchmark without a new key

Add corpus manifest, synthetic speech and noise generator, real-time pacing, metrics, and one file
per measured provider in `scripts/bancada-de-voz/`. It runs outside CI and the product.

Without new credentials, run the open candidate on the VPS and Laya for CPU and latency only, using
fixed questions. With the existing DESA-10 key approved through DESA-19 decision 2, test the current
`gpt-4o-mini-transcribe` and Gemini Live on both lines. The USD 5 allowance is shared across the two
tasks.

Acceptance checks
- Only manifest and code go in the diff. Keep audio, keys, and raw voice-text results out.
- Print the measurement table and spend. Stop before exceeding the supplied cap.
- Record the date, model, number of sentences per case, both lines, and unmeasured items in this
  document's Measurements section in the part 1 PR.
- Prove 20 ms pacing with an injected clock.

Acceptance fails for throughput masquerading as latency, accepting “Mendonca” as an exact name match,
or labeling altered synthetic voices as atypical speech.

<a name="fatia-1b-a-bancada-mede-os-externos-e-o-jev"></a>

### Part 1b. External transcriber and Jev benchmark

From decisions 1 and 2 on November 15. Limit changes to `scripts/bancada-de-voz/` and avoid
overlapping `call-session.ts`. Add one file in `servicos/` per provider (Deepgram Nova-3, AssemblyAI
Universal-Streaming, and Soniox), with a dated source, the provider's vocabulary feature (keyterm,
keyterms, or context), zod for every response, and mock-server tests. Add `decisores/jev.ts` with
the same questions and result shape as `decisores/laya.ts`.

Before spending, check language documentation for streaming Portuguese and record a dated source.
Skip services that lack it.

This part runs Jev on synthetic text using approved `JEV_API_KEY` and `--teto-usd 1`. Run the other
three only after the keys arrive through the vault and within the USD 10 shared DESA-10 allowance.
Until then, report Unmeasured, key unavailable.

Acceptance checks
- Mock-server tests pass in CI without keys.
- Keep credentials, audio, and raw voice-text output out of the diff. Keep credential values out of
  logs, the PR, task records, and fixtures. Verify the run log omits the key.
- The benchmark stops before exceeding the cap and reports spend per service.
- Add the service table (WER, exact names, partial and final latency, and dated price) and the Jev
  table (accuracy with labeled inputs and p50/p95 latency) to Measurements, as in round 1.

<a name="fatia-1c-o-filtro-medido-onde-ele-importa"></a>

### Part 1c. Filter benchmark on labeled cases

Based on round 2. Change `scripts/bancada-de-voz/` only, without modifying `call-session.ts`,
`packages/`, migrations, or dependencies. Evaluate both models on the same corpus with expected
answers for each question, to inform decision 3 and part 6 with accuracy and latency.

Use invented text, never from calls. The decision models consume text and need no audio.
- **Misrecognized reading.** Include at least one plausible error for each vocabulary term, such as
  “meu dom” for “Mendonça,” with the expected reading. Also include sentences with no target term
  and an expected answer of no change.
- **Background.** Include labeled caller speech and background text from TV, a person in the room,
  or an announcement.
- **Completion.** Include complete thoughts and mid-thought pauses, such as stopping partway through
  reading an ID number.

Report accuracy, latency p50 and p95, failures, and spend by model and question. Separately count
caller turns each model incorrectly marks as background above the part 6 threshold. This measures
the most serious error.

Run Jev using `JEV_API_KEY` within the remaining USD 1 from decision 2, and run Laya on the VPS
without provider spend.

Acceptance checks
- Store the expected answer for each item in the manifest. For each question, test that the accuracy
  calculation correctly scores a fake model programmed to get items wrong.
- Count correct no-change reading decisions. A model that always changes the text must lose points.
- **Enforce the spending cap when an in-flight call exceeds its reservation** (nonblocking #262
  review note). If actual cost exceeds the reserved worst case, stop any new request and report the
  overshoot. Test with a mock request that costs more than reserved.
- Keep keys, audio, and raw results out of the diff. The #262 test for absence of the key from the
  run log remains in place.
- Add the table and unmeasured items to Measurements, following rounds 1 and 2.

Reject a benchmark that labels every background case negative, uses only trivial recognition errors
such as "Mendonca", or gives the models different corpora.

<a name="fatia-2-o-contrato-e-o-transcritor-simulado"></a>

### Part 2. Streaming contract and simulated transcriber

Add the contract and related types in `types.ts` (`StreamingTranscriber`),
`transcribers/simulated.ts`, directory discovery, and disabled wiring in `call-session.ts`. Behavior
changes only if an agent requests transcription.

Acceptance checks
- Verify `call-session` behaves byte for byte as before without a selected transcriber.
- With the simulator, verify that each audio chunk reaches the engine and transcriber, and each new
  partial emits `callerActivity({ words: true })`.
- An opening failure records `transcriber_failed` and the call continues.

Implementation decisions from #245 (architect review, November 15)
- An opening failure throws `TranscriberOpenError` with a known reason code. Map timeouts to
  `unreachable` and other errors to `unexpected_response`.
- A missing key records `rejected` and the copy explains the key is rejected or missing. No separate
  reason is needed because part 4 prevents selecting a component without its required key.
- Encrypt `transcriber.<id>.api_key` following `engine.<id>.api_key`.
- Label ledger rows `transcriber:<id>` to distinguish a voice engine with the same ID.
- Read the selection through `CallSessionInput.transcriberId`. The process does not yet invoke
  `loadTranscribers()`, so production loads no transcriber before part 4.
- Send only the first `maxVocabulary` vocabulary terms to the component.
- New words in either a partial or final segment emit the speech signal.

**Original rollout on November 15 after #245 review.** Under rule 4 of `GOVERNANCE.md`, keep #245
until part 4 provides the first usable operator path. Keep its fragment for that release. Start
parts 3 and 4 from `feat/transcricao-contrato-simulado`, the #245 branch, rather than `main`. When
`main` moves, merge changes from `main` into that branch without rewriting it. Merge the three PRs
in order: #245, part 3, then part 4.

**Revised rollout.** DESA-398 says pipeline parts 3 to 5
(`docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`) can proceed before R12 chooses a winner, and
they need the contract on `main`. #566 brings #245 with `main` merged, disabled by default. The project owner
approved the exception to rule 4 on November 25 in "2026-11-24 — motor em pipeline entra desligado
antes da tela" (option A). No engine uses the component, and the voice process does not call
`loadTranscribers()`. Panel and database stay the same. Parts 3 and 4 start from `main`, and the
design says part 4 keeps the winning component. Merge the #245 fragment as `nothing_changes`.

<a name="a-passagem-entre-agentes-a-peça-é-do-trecho-1611-depois-do-304"></a>

### Transcription belongs to a leg during agent handoff (November 16, after #304)

#304 (R13 part 4a, `cd3f63e`) lets a call change agents. Each agent handles a `Leg` in
`call-session.ts` with its own engine, guard, and cost. The ledger row carries that leg's
`agent_id`. The question is whether transcription follows the agent or stays with the call.

Each leg uses its agent's transcriber, as it does the voice engine.
- Part 4 saves transcriber selection on the agent with its own processing location and price. An
  agent selecting None must stop sending speech to an external provider used by the prior agent.
- Language and vocabulary follow the agent. Open the component with the agent's `language` and
  `vocabulary`, so a new agent can recognize different names.
- #304 cost per agent stays accurate only if usage is charged to the leg that incurred it.

Handoff behavior
1. **Same transcriber and options.** Reuse the open connection if the next agent has the same
   transcriber, language, and first `maxVocabulary` terms. Move it to the new leg without a second
   connection or transcript gap. Charge future usage to the new leg.
2. **Different or no transcriber.** Start opening a new transcriber with the receiving agent's
   engine. The handoff waits only for the engine, as in #304. Close the prior transcriber at the
   switch and charge its last usage to the old leg. The new transcriber receives audio once open.
   Close it immediately if it opens after hang-up or after another handoff. On failure, record
   `transcriber_failed` and continue.
3. **Direct-engine transcript gap.** The extra transcriber only feeds timeline and filter.
   Engine-side recognition continues to provide timeline text (part 5). In the pipeline (DESA-13),
   the transcriber supplies the brain input, so it must be ready or reused before handoff completes.
4. For simulated calls, use `CallSessionInput.transcriberId` to override every leg as with the
   simulated engine in DESA-47. Otherwise use the agent setting from part 4.

#245 updates (part 2 contract)
- Keep `StreamingTranscriber` and existing types in `types.ts`. Update the wiring in
  `call-session.ts`.
- Move session-level `transcription` and `transcriberMeter` into each `Leg`, with leg-level usage
  and cost. Sum voice engine and transcriber costs per leg, then sum the legs under the call
  ceiling. Include leg `agent_id` on `transcriber:<id>` ledger rows.
- The `piece` currently calls the guard captured at open. After handoff, that guard was stopped by
  `from.guard.stop()` and would miss speech. Send signals to the active leg's guard and ignore
  events from replaced components using the same `current()` check as replaced sessions.
- `transport.onAudio` sends each frame to the active leg's transcriber.
- Add `agentId` to `transcriber_failed` after handoff following `transcript_agent`.

Additional acceptance for part 2
- With the same transcriber on both agents, handoff opens no second connection and later cost rows
  use the new `agent_id`.
- When switching to None, close the transcriber at handoff, charge its final use to the old leg, and
  send it no more audio.
- When a new transcriber opens slowly, handoff completes without waiting. The transcriber starts
  receiving audio when ready. If ready after call end, close immediately.
- New text after handoff arms the receiving agent's guard.

Add the follow-up in its own commit on #245's `feat/transcricao-contrato-simulado` branch after
merging `main` at `cd3f63e` or later. Review #566, the independent successor to #245, before
merging. See rollout above. Parts 3 and 4 branch from `main`.

<a name="fatia-3-a-peça-do-vencedor"></a>

### Part 3. Implement the benchmark winner

Add one file in `transcribers/` with dated sources in the header, vocabulary support, zod responses,
a key check, and a mock-server test. Requires part 1 measurements.

Acceptance checks
- Run the corpus and reproduce the Measurements figures within two percentage points.
- Test that a connection opening after call end or after the opening timeout closes immediately.
  Both cases leave no open connection. The #245 verifier noted that part 2 handles this without
  tests. A leak on a real provider could continue billing.

<a name="fatia-4-a-escolha-na-tela"></a>

### Part 4. Select transcription in the panel

On the agent page, offer transcriber selection (default None) and an encrypted key tested with
`checkKey`. Explain that an extra transcriber adds to the direct engine's costs. Add the nullable
agent column through a migration, preserving existing behavior. Use three language dictionaries. The
voice process calls `loadTranscribers()` and passes the agent's `transcriberId` when opening a call.
Give `transcriber:<id>` a Costs label. Test `transcriber_failed` copy in all three dictionaries
because the current `as Record` can hide a missing key.

Acceptance checks
- Select a transcriber, save, reload, and confirm the selection. Show a fixed reason code and
  explanation when a provider rejects the key.
- Merge part 3 immediately before this part under rule 4. #245 (part 2) is already scheduled to
  merge separately through #566 while disabled. The project owner approved that exception on November 25 in
  "2026-11-24 — motor em pipeline entra desligado antes da tela" (option A).
- Reference `transcribers/` in `docs/doctrine/um-arquivo-por-peca.md`. The fence covers it since
  #245. This authority document needs the project owner's explicit approval through the lead's batch.
- Use the real creation time for the migration. It must not be later than its commit and must follow
  the most recent migration on `main` at PR time.

<a name="fatia-5-a-linha-do-tempo-com-o-texto-da-peça"></a>

### Part 5. Use the extra transcriber in the timeline

On direct engines with an extra transcriber selected, use its caller text in the timeline and retain
the voice engine's recognition as a second reading.

In a simulated call with the simulated transcriber, verify that the timeline shows its text.

<a name="ordem-das-fatias-6-a-9-proprietario-1611"></a>

### Order of parts 6 to 9 (project owner, November 16)

The November 16 decision unlocks parts 6, 7, 8, and 9 in that order after DESA-56 (SIP port work).
Parts 2 to 5 await external transcriber keys and do not gate parts 6 to 9.

<a name="fatia-6-o-filtro-jev-na-chamada"></a>

### Part 6. In-call filter (Jev)

Start from `main`, independent of #245. Add `DecisionModel`, `DecisionQuestion`, `DecisionAnswer`,
and `DecideResult` in `types.ts`, `deciders/simulated.ts`, `deciders/jev.ts` (POST without SDK, zod
response validation, `checkKey`), and the three questions in one file. In `call-session.ts` read the
caller `transcript` (see Text sources), ask the current leg's model, and store annotations in
timeline and transcript. Read `calls.decision_model`, with off when absent. In this part
configuration has no panel yet. Part 7 adds it.

Acceptance checks
- With filtering off, behavior stays byte for byte: no requests and no timeline additions.
- Late decisions after turn end create an observation and do not affect the turn.
- A background decision at confidence 1.0 does not remove a segment from the reasoning input or the
  timeline.
- Reading never changes raw text. Attach a vocabulary suggestion at confidence ≥ 0.8; 0.7999 fails,
  and exactly 0.8 passes (boundary requested in #281 review).
- Caller text goes only in `state` and never changes the fixed questions, even if it directly
  addresses the classifier.
- With Jev unavailable or slow, continue the call and count requests over 1 s as late.
- After handoff, the decision model is organization-wide. Annotations use the `agent_id` of the leg
  when speech occurred.
- Record Jev cost in the ledger at the price in the model file, with dated source in its header.
- Include bench results in the PR for each reading case type (missed correction versus no-change
  examples corrected below the threshold), p50, p95, and timely decisions. Use synthetic text only
  and stay within the USD 1 cap from decision 2 (about USD 0.026 used at this point).
- Report end-of-speech to decision latency in the PR.
- Keep keys out of log, PR, task, and fixture.

Later work: Laya (8 and 9), panel (7), and streaming partials from the transcriber (4).

<a name="fatia-7-o-filtro-na-tela-e-a-retenção-da-typesafe"></a>

### Part 7. Filter panel and TypeSafe retention notice

In organization Settings, offer None or Jev (Laya comes in 9), an encrypted Jev key tested with
`checkKey`, fixed refusal reasons, and a confirmation for sending text to TypeSafe. Add copy in
three languages. Use `settings` for the selection without a migration. Add the TypeSafe retention
policy to `docs/guides/filtro-de-fala.md` in all three languages.

Acceptance checks
- Select Jev, confirm data transfer, save, reload, and see the selection. Saving without
  confirmation fails. Show who confirmed and when.
- Owners and administrators can change the setting. Other roles have read-only access. Verify in
  route tests.
- Timeline shows background and reading as suggestions alongside the unchanged transcript and shows
  a late decision as an observation.
- The guide records the TypeSafe policy with dated source and the screen summarizes it. If the page
  gives no retention period, hold the PR for the project owner's decision.
- Name a processing country only with a dated provider URL. Otherwise say it is undeclared. With
  `processingLocation: undeclared`, test that the copy names no country.
- **Unknown cost is not zero.** A Jev timeout, network failure, or malformed response currently
  produces no ledger row. Estimate the input at the dated file price, write a row marked estimated,
  and include it in the ceiling. Test all three paths, following part 4 of R4.
- The release fragment explains that filtering is off by default for existing installations.

Architect's November 16 adjustment when opening this part alongside track B

- Give the filter its own `/settings/speech-filter` page and add its item in `settings/layout.tsx`,
  like `/settings/brains`. Leave `settings/page.tsx` to R4 part 4b on track B.
- The no-migration decision covers the selection in `settings`. Estimated cost needs a new column.
  R4's `cost_measured` (#354) represents an unmeasured cost with zero in the ledger and no
  contribution to the ceiling. Here record a nonzero estimate and count it. Add a forward-only
  migration with
  `alter table usage_ledger add column cost_estimated boolean not null default false;`. Existing
  rows and voice usage are `false`. This does not depend on #354.
- Estimate tokens from sent `state` and questions using the pricing file's counting rule. Set
  estimated output to zero and explain it in the PR.
- Defer the Estimated marker in `/costs` and call detail until after R4 4b. Here show it in the
  timeline and include it in totals.

Scope: `apps/panel/src/app/(app)/settings/speech-filter/**` (**new**),
`apps/panel/src/app/(app)/settings/layout.tsx` (menu entry),
`apps/panel/src/app/api/v1/speech-filter/**` (**new**), `apps/panel/src/server/settings.ts` (filter
keys), `apps/panel/src/i18n/*/speech-filter.ts` (**new**), `apps/panel/src/i18n/*/timeline.ts`
(label, suggestion, observation), `apps/panel/src/app/(app)/calls/[id]/**` (filter annotations),
`apps/voice/src/call-session.ts`, `apps/voice/src/speech-filter*`,
`packages/voice-engine/src/deciders/**`, `db/migrations/<novo>_custo_estimado.sql`,
`docs/guides/filtro-de-fala*.md`, and `.changes/`. Track B also edits `layout.tsx`,
`server/settings.ts`, `timeline.ts`, and `calls/[id]/**` (4b cost marker). Merge `main` into the
later part.

November 16 evening update after DESA-73 reviewed the TypeSafe policy

- **No fixed retention period.** At https://typesafe.ai/legal/privacy-policy ("Last updated Nov 19,
  2025", read November 16, 2026 at 20:07Z), the Retention section says data stays "for as long as
  reasonably necessary to provide you with the Services, or otherwise in support of our business or
  commercial purposes" and is deleted on request. The page gives no period in days. Ask the project owner
  before offering Jev in the panel.
- The same page's International Visitors section says the service is hosted in the United States. In
  7b, set `processingLocation: 'US'` in `deciders/jev.ts` with dated source in a comment. Cite it in
  the notice. Keep the `undeclared` test for models without a source.
- Split part 7 to keep independent work moving.
  - **7a, estimated cost.** Add `<carimbo>_custo_estimado.sql`, estimate missed, unreachable, and
    malformed Jev requests in `apps/voice` and `packages/voice-engine/src/deciders/**`, and cover
    all three tests. No panel or guide work. The release fragment records no behavior change for
    existing installations. Apply the Unknown cost is not zero acceptance criterion.
  - **7b, panel, timeline, and guide.** Complete the remaining criteria with the dated country
    source. Start after the project owner answers. Follow that decision on the retention explanation.

Architect's November 16 update at 21:10Z after merging 7a

- Part 7a is on `main` in #359 (merge `3a44763`). Three items remained open.
  - The timeout after reading the response in `deciders/jev.ts` (near line
    142) had no test. Add one separately to check that the row carries a positive estimate and
    `cost_estimated = true`;
  - HTTP errors (401, 429, 4xx, 5xx) still record no charge. TypeSafe charges for these requests
    were unmeasured.
  - The estimate uses the worst case of one token per byte, about 1.6 times the measured usage.
- Following reviewer feedback, Costs and call detail must show both Unmeasured cost
  (`cost_measured`, #354) and Includes estimate (`cost_estimated`, #359) on the same aggregates.
  Deliver in the Costs work after R4 part 4b. Test a period containing one row of each type and
  check that both notices show.

Architect's November 17 update after the project owner answered DESA-75

- **Option A.** The project owner answered on November 17 at 10:55Z in DESA-75 ("Sobre Jev, sem problemas.").
  Offer Jev in the panel and keep default off. Do not write to TypeSafe at this stage. Start 7b from
  current `main`.
- The notice states that TypeSafe holds submitted text as needed for service or commercial purposes,
  deletes it on request, and hosts the service in the US. Cite
  https://typesafe.ai/legal/privacy-policy ("Last updated Nov 19, 2025", reviewed November 16,
  2026). Avoid promising a fixed period, presenting no training as a retention assurance, or naming
  another country. The guide uses the same dated page and explains how to request deletion.
- Additional 7b acceptance criteria (November 17 board rule requested by the PR coordinator)
  - Every PR saving `decision_model.*.api_key` through the panel cites the project owner's DESA-75 decision at
    10:55Z on November 17 (option A). The developer adds it and the verifier checks it.
  - The verifier and reviewer compare the notice and guide in all three languages against the
    policy, sentence by sentence, for the three claims above. Additional claims fail acceptance.
- Part 7a is on `main` (#359 and timeout test in #362). Part 7b reuses the migration and cost tests.

<a name="fatia-8-o-serviço-do-laya"></a>

### Part 8. Laya service

On November 18 the owner chose option A for request 4. Build the image under `deploy/laya/` and
publish through `publish-image.yml`. Split the part because the agent account lacks workflow scope
and only the owner changes `.github/workflows`.

**Merge order:** 8a, then 8b, then 9. Part 9 requires a version with a published `deskvoice-laya`
image. Otherwise enabling it would attempt to pull a nonexistent image.

<a name="fatia-8a-a-imagem-o-serviço-e-a-peça-desenvolvedor"></a>

#### Part 8a. Image, service, and integration (developer)

Add `deploy/laya/` (Dockerfile and a minimal HTTP server for the three decision primitives), the
`laya` service under profile `laya` in `docker-compose.yml` (internal network, no published port,
`mem_limit`, `cpus`, `healthcheck`, image
`${DESKVOICE_IMAGE_PREFIX}/deskvoice-laya:${DESKVOICE_VERSION}`), and `deciders/laya.ts`, with
measurement under the CPU cap. Generic `image_ref` in `install/_common.sh` already supports
`image_ref laya <version>`. Update its comment to mention `laya`. Keep `laya` outside `APP_SERVICES`
in `install/_common.sh` so `update.sh` and installer do not pull it by default. Leave `.github/` to
8b. Build locally for measurements and tests. The image and `install/_common.sh` require a second
review.

Acceptance checks
- Embed weights in the image at a fixed, digest-checked revision and pin Dockerfile base images by
  digest. Test startup and response with no internet egress.
- Verify weight and package licenses with a dated source and record them in `CREDITS.md`.
- Under the selected CPU cap, report p50 and p95 for three-question runs with one and three
  concurrent calls, plus memory and cores. Compare simulated call audio with and without busy Laya.
  If it interferes, lower the cap and report how that affects timely decisions.
- Report image size in the PR, one of the gaps from decision 4. Leave arm64 unmeasured in 8a and
  verify it in the 8b rehearsal below. Under decision 0017, publish the version tag only if both
  architectures are present.
- With profile disabled, verify `docker compose config` and the images pulled by `update.sh`
  preserve upgrade behavior.
- Run the round 3 corpus against the service. Require accuracy within two percentage points.
- Include the `publish-image.yml` changes needed in 8b as PR text only: add the fourth image to the
  matrix, `merge`, and `verify-public`. Make no commit in `.github/`.

The `paperclip` user running the developer and verifier cannot access Docker, and CI's `images` job
does not build `deploy/laya/`. Granting Docker access to `paperclip` is outside this part and
belongs to DESA-148. The architect recommended granting it and the board chose B, leaving permission
unchanged. Option A gives root-equivalent authority and requires the project owner's direct approval. Follow
the DESA-148 division of work below.

| Acceptance item | Executor | Environment |
|---|---|---|
| Server code, `deciders/laya.ts`, unit tests, and route tests | Developer, checked by the verifier | `paperclip` without Docker, and CI |
| Dated weight and package license sources in `CREDITS.md` | Developer, checked by the verifier | Source review without Docker |
| Confirm model weight revision and base images are pinned by digest. | Developer writes the Dockerfile and the verifier reviews it. | Source review without Docker |
| Build the AMD64 image and measure its size | Maintainer | vps-deskvoice |
| Start and respond without external network access. | Maintainer | vps-deskvoice, on a Compose network without egress and without host firewall changes |
| CPU-capped benchmark (p50/p95, one and three calls, memory, cores, and call audio with and without a busy Laya) | Maintainer | vps-deskvoice |
| Round 3 corpus against the service within two points | Maintainer | vps-deskvoice |
| `docker compose config` and the `update.sh` image list without the profile | Maintainer. The developer also covers the `update.sh` list without Docker in `install/test/`. | vps-deskvoice and CI |
| ARM64 build | Unmeasured in 8a. Enabling binfmt (QEMU) requires the project owner's approval. Leave it to the 8b rehearsal, which builds both architectures. | Part 8b rehearsal run |

The maintainer builds and starts the image in profile `laya` beside vps-deskvoice without host
firewall changes or restarts, then removes the fixture. Add results, date, exact head, and executor
to the PR. If an item cannot be measured there, move it to the 8b rehearsal or state that it was
unmeasured.

Decision 0017 requires both architectures on a release tag. The 8b rehearsal covers ARM64. If it
cannot build ARM64, stop 8b and hold part 9.

<a name="fatia-8b-a-publicação-da-quarta-imagem-dono"></a>

#### Part 8b. Publish the fourth image (owner)

The maintainer or the project owner edits `publish-image.yml` based on the 8a PR text. The architect and
verifier review the change.

Acceptance (publication workflow rule, coordinator note of November 17)
- Require a link to a rehearsal run of the existing `workflow_dispatch` with `ensaio: true`. It must
  build all four images for both architectures, construct indexes with `--dry-run`, and pass
  `verify-public`.
- Run `actionlint` on the changed workflow and require a clean result.
- Make GHCR package `deskvoice-laya` public before rehearsal because `verify-public` makes
  unauthenticated requests. The design assumes a new package starts private. Default visibility in
  this organization was unverified.
- Releases still build Laya when Laya source has not changed because they publish all images.
  Measure the additional `publish-image` time in rehearsal and record it in the PR.

<a name="fatia-9-o-laya-no-instalador-no-agente-e-na-tela"></a>

### Part 9. Laya installer, installer agent, and panel

Add the installer question to `install.sh` (default No and `DESKVOICE_LAYA` for `--yes`), converge
the `laya` profile through the installer agent as with `whatsapp`, expose desired and actual status
at `/api/v1/system/agent`, add Laya to decision models with accuracy disclosure, and ship
`docs/guides/laya.md` in all three languages. Installer and upgrade require careful review.

Acceptance checks
- If enabled at installation, finish with Laya running and show Enabled in the panel.
- If initially off, enable from the panel without SSH. The agent pulls and starts it while the panel
  shows Installing, then Running. Disabling stops and removes the container.
- If short on disk or memory, skip pulling and show the reason using the same vocabulary as WAHA.
- An upgrade of an older installation does not enable or download Laya. Verify in browser coverage
  in the install job by upgrading from the previous release and checking that the image and service
  are absent.
- Test that the prior-version installer agent reads both the new and old response line.
- Laya is never the default decision model, and the accuracy note appears beside it.
- The agent's `--dry-run` explains what it would do for Laya.
- The fragment explains the default-off behavior and how operators can enable it.

<a name="onde-esta-frente-toca-as-outras"></a>

## Dependencies

| Integration point | R3 recognition (DESA-10 part 2 = DESA-27) | R11 noisy environments (DESA-24 part 1 = DESA-26) | This work | Coordination |
|---|---|---|---|---|
| `VoiceSessionConfig` in `types.ts` | Adds `vocabulary` | Adds `listeningEnvironment` (R11 part 2) | Add types beside `VoiceSessionConfig`, without changing it. | Independent fields and types. The later change rebases. |
| `VoiceSessionEvents` | — | Adds `callerActivity` and `closeCallerTurn` | The component emits `callerActivity`. | Part 2 requires DESA-26 merged. |
| Vocabulary | Adds `agents.vocabulary` and the term rules. | — | Reads the same vocabulary without a new column. | Part 3 requires DESA-27 merged. |
| Engine opening messages | Changes `transcription` and `inputAudioTranscription`. | Changes VAD and noise reduction. | Keeps engine opening unchanged. | No overlapping text changes. |
| `call-session.ts` | Passes vocabulary to the engine. | Connects the guard to the events. | Sends audio to the extra transcriber and connects the filter. | All three touch the same file. Merge DESA-26, DESA-27, then part 2 of this work. |
| Caller audio before provider processing | `resample` ships without changing an image (#161, merged). | If adopted, use local noise suppression at 8 kHz before engine resampling. | The transcriber and voice engine receive the same input frame. | If adopted, suppress noise before sending to either consumer. |
| Silence guard | — | Arms on `callerActivity`. | The transcriber gives OpenAI partial text and the filter supplies an end-of-thought signal. | The filter may shorten the guard deadline. It cannot extend it. |
| Benchmark | Part 4 (exact names, model repeats name) | Parts 4 and 5 (noise and timeouts) | Part 1 creates the benchmark | One benchmark under `scripts/bancada-de-voz/`. This work starts it and the others add separate case files. |
| Agent handoff (R13, #304) | — | — | Transcriber follows the call leg, like the voice engine. | See Agent handoff above. Merge `main` to #245 and move the transcriber into `Leg`. |
| Benchmark spend | DESA-19 decision 2 (USD 5) | Uses the DESA-10 decision. | Charge the same shared cap. Request 1 below covers additional spend. | One statement with spend per workstream. |

<a name="o-que-a-desa-13-pipeline-herda"></a>

## Components reused by the DESA-13 pipeline

- `StreamingTranscriber`, the simulator and chosen provider in `transcribers/`, selection in the
  panel, and encrypted key. The pipeline does not add a separate transcriber.
- DESA-10 vocabulary already passed to the component
- `TranscriptPiece.final` and `alternatives`. The brain receives the final text, and the filter
  reads alternatives.
- `DecisionModel` and its three questions. In Pipeline, completion contributes to reply timing,
  while background and reading annotations give context before the reply.
- Proposed 700 ms transcription limit until DESA-13 provides its measured budget.
- The pipeline owns reply timing and its own voice activity detection, which DESA-24 left out.

<a name="regras-de-produto"></a>

## Product rules

- Transcription and decision models are optional, with one file per provider. The capabilities apply
  generally and the operator chooses providers.
- The feature adds no dialing and leaves outbound policy, ceilings, and do-not-call behavior intact.
- Upgrades need no action. Null transcriber and decision settings preserve the existing behavior
  byte for byte.
- Configure from the panel without SSH. Provider keys belong to the operator, and no data leaves the
  server without an enablement and confirmation step. Laya runs optionally on the VPS and is enabled
  through the installer agent. The manual benchmark is outside the product, with no product fee or
  telemetry.

<a name="fora-do-escopo"></a>

## Out of scope

- Wideband bridge for WhatsApp and browser calls. Open separate work only if measurement shows a
  gain (Part 4).
- Mid-turn decision injection for direct engines. DESA-14 implements their shared context path.
- Replacing the direct engine's side-channel recognizer in the opening message. DESA-19 decision 3
  kept `gpt-4o-mini-transcribe` pending measurement.
- Post-call recording transcription through the new component (`RecordingTranscriber`) can use the
  winner separately.
- Individualized models for atypical speech and an alternate channel for a caller who cannot be
  understood are separate product decisions.
- Source separation of a caller's speech and background voices in audio is outside DESA-24.

<a name="decisões-do-proprietario-15112026"></a>

## Project owner's November 15, 2026 decisions

The lead included three requests. The project owner responded through the coordinator terminal on November 15
(board comment on DESA-25).

1. **External transcribers, A.** Measure Deepgram Nova-3, AssemblyAI Universal-Streaming, and Soniox
   under USD 10 beyond DESA-10's USD 5 (DESA-19 decision 2). The three keys are pending. The project owner
   supplies them through the Paperclip secrets vault and not through tasks or comments. Until then,
   report external measurements as unavailable.
2. **Jev, A.** Benchmark on synthetic text only with a USD 1 cap. The vault entry `jev_api_key` is
   exposed as `JEV_API_KEY` to the developer and verifier. Keep the key value out of logs, the PR,
   task records, and fixtures.
3. Decide whether to include Laya after measurement. Until then, keep it in the benchmark.

See parts 1b and 6 for implementation effects.

<a name="decisões-do-proprietario-16112026"></a>

## Project owner's November 16, 2026 decisions

Recorded through the roadmap coordinator terminal in a DESA-25 board comment.

- **Laya optional in product (decision 3).** Offer it in the installer or panel without SSH and
  include a guide. Keep it off by default and never the default filter. Display the near-chance
  results from the bench. Preserve existing behavior on upgrade. See Laya deployment and parts 8 and
  9.
- **Approve Jev for real calls.** Keep it off by default and enable per organization with notice of
  data transfer to TypeSafe. Name its processing country only with a source. Review and record the
  retention policy before release. It may annotate transcripts and suggest readings without altering
  them. See Cost and consent and parts 6 and 7.
- Merge parts 6 to 9 after DESA-56, the SIP filtering work.

The Gemini key was configured on the real installation. The maintainer handles real Gemini provider
checks for vocabulary and Noisy mode, as for OpenAI.

<a name="decisões-do-proprietario-18112026"></a>

## Project owner's November 18, 2026 decisions

In DESA-121 item 1, the project owner replied on November 18 at 16:30Z: "Pode seguir com sua recomendação nas
decisoes necessarias" (recorded by the board at 16:35Z).

- **Laya image (decision 4), A.** Put it in `deploy/laya/` and have `publish-image.yml` publish it
  as the fourth image on each release. Require a rehearsal link and clean `actionlint` for the
  workflow PR, per the November 17 coordinator note. See 8a and 8b.
- **Revision to image pinning.** The original option A pinned Laya by digest in Compose. The
  November 18 correction follows the three other project images by using a version tag in Compose,
  because the digest becomes known only after `publish-image.yml` publishes and Compose at the same
  release already references it. Third-party images remain pinned by digest, as do Laya weights and
  base images.

<a name="pedido-de-decisão-4-onde-a-imagem-do-laya-é-publicada-respondido-em-1811-a"></a>

## Decision request 4. Where to publish the Laya image (answered A on November 18)

**Request owner.** Architect. **Decider.** Project owner because it changes a workflow. **Waiting on
this decision.** Part 8. Parts 6 and 7 can proceed.

<a name="opções"></a>

### Options
- **A.** Define `deploy/laya/Dockerfile` here and publish Laya with the other three through
  `publish-image.yml` every release, initially pinned in Compose by digest. The owner changes the
  workflow, and each release builds a large CPU PyTorch image with weights.
- **B.** Create `DeskLabs-OpenSource/deskvoice-laya` with its own workflow like the WaCalls fork.
  Pin its digest in Compose. This adds a repository to maintain and gives Laya an independent
  version.
- **C.** Build on the operator's VPS on enable with `docker compose build`. Each installation
  downloads PyTorch and weights from PyPI and Hugging Face without a pinned final image. Building
  takes minutes on four vCPUs.

<a name="recomendação"></a>

### Recommendation
Recommend A so the image uses the project's usual digest, public verification, and two-architecture
release path. Its contents change only when its code changes. Option C has the greatest supply-chain
uncertainty.

<a name="se-ninguém-responder-em-7-dias-vale-a-fatia-8-não-começa"></a>

### If nobody responds in 7 days, hold part 8.
Parts 6 and 7 can deliver the Jev filter while Laya waits.

<a name="não-medido"></a>

### Unmeasured
Image size including CPU PyTorch and weights, ARM64 compatibility, and the added duration in
`publish-image`.

<a name="não-medido-deste-documento"></a>

## Unmeasured at design time

- Only CPU Whisper was benchmarked in round 1. `gpt-4o-mini-transcribe` and Gemini Live still needed
  the DESA-10 key. External measurements were approved on November 15 (decision 1), with keys
  pending, and Jev (decision 2) ran on text only in rounds 2 and 3. Other transcribers in the
  candidate table have price and feature evidence from November 14, 2026, without accuracy results.
- Round 1 did not record VPS load or compute run-to-run variance. The four Piper voices are
  synthetic and do not represent regional accents. Atypical speech remained unmeasured without an
  appropriately licensed open Portuguese corpus.
- Deepgram, AssemblyAI, and Soniox streaming Portuguese support was unconfirmed by pricing pages.
- Pricing, vocabulary, and Portuguese support for ElevenLabs, Speechmatics, Google Cloud, Azure, and
  AWS.
- Jev and Laya accuracy, latency, and precise API formats were initially drawn from provider or
  secondary sources. The Laya Hugging Face card was outside the review. The 0.59 versus 0.97 result
  came from two blogs whose methods were unverified.
- Whether the three filter questions are accurate enough on real partial transcripts. Round 3 uses
  invented text without measuring run-to-run variability. The verifier did not rerun paid Jev
  requests. The timely-decision rule and 0.8 cutoff are proposed values.
- The 700 ms transcription target is an estimate.
- The wideband gain over narrowband.
- Direct-engine time from the end of speech to first audio, required to assess parallel
  transcription as context.
- An open Portuguese atypical-speech corpus with licensing for this use.
- The conclusion that Project Relate and Voiceitt offer no public third-party streaming API was
  based on sources from 2023 and 2024 and the lack of a finding in 2026. No official statement was
  found.
- Laya as a service (image, CPU cap, effect on call audio) and its ARM64 build. Prior Laya runs used
  a virtual environment. Round 3's 2.3 GB measurement ran without a cap.
- TypeSafe retention policy review on November 16 found no period in days. The question went to
  the project owner (part 7 evening adjustment). Authenticated pages such as console, contract, and DPA were
  not reviewed.
- Whether engine-side final transcripts, which feed the filter without a selected transcriber, make
  the same name errors as the synthetic corpus imagines. Neither `gpt-4o-mini-transcribe` nor Gemini
  output was used to generate those cases.
