<a name="motor-de-voz-em-pipeline-transcrição-cérebro-e-voz-escolhíveis-com-elevenlabs-r5"></a>

# Voice pipeline with configurable transcription, reasoning, and synthesis (R5)

> Architect's design, November 17, 2026. November roadmap item R5 (DESA-13). Depends on R4 (model
> catalog, completed) and R12 (transcription, in progress). R3 vocabulary is already on `main`
> through `VoiceSessionConfig.vocabulary`.
>
> **Status as of November 17.** Parts 1a (synthesis interface, #393) and 1b (key and voices in the
> panel, #412) are on `main`. Part 2 (streaming `Brain.chat`, #419) is on `main` with the section
> 3.2 usage contract updated to account for every sent request. Brain latency in 3.5 remains
> **unmeasured** because the benchmark lacked keys. Part 2b (`Brain.chat` on Anthropic, with
> streaming transport separate from API format, #423) is on `main`. Part 2c (`Brain.chat` on Gemini,
> with `providerState` for thought signatures) is in #425. Parts 3 to 6 had not started at this
> point.

<a name="1-o-problema"></a>

## 1. Problem

Direct engines (Gemini Live and OpenAI Realtime) bundle transcription, reasoning, and synthesis
under one provider. The project owner asked for ElevenLabs synthesis ("Adicionar ElevenLabs como modelo de
voz"), better reasoning, and better speech recognition. The pipeline gives each component its own
panel selection, pricing, and failure handling.

**Latency** is the main risk. A direct engine listens and speaks in one process. A pipeline turn
goes through three providers in series. Measure the combined delay to detect slow conversations.

<a name="2-o-que-já-existe-e-o-que-falta"></a>

## 2. Existing components and missing work

| Component | Source | Pipeline requirements |
|---|---|---|
| Streaming transcription | The `StreamingTranscriber` contract and simulated transcriber from **#245** (R12 part 2) go to `main` first in #566, which picks up the earlier work, disabled by default. The project owner approved an exception to rule 4 on November 25 through "2026-11-24 — motor em pipeline entra desligado antes da tela" (option A). DESA-398 says parts 3 to 5 need not wait for the real R12 transcriber choice. R12 part 4 adds that choice. | A real transcriber selected from R12 measurements |
| Vocabulary | `VoiceSessionConfig.vocabulary` (R3, on `main`); `StreamingTranscriber.maxVocabulary` (#245) | Pass the field through to transcription. |
| Brain | `Brain` in `packages/voice-engine/src/brains/` (R4, on `main`): `listModels` and `completeJson` | **Streaming conversation with tools.** The current brain sends one non-streaming request for JSON without tool calls. |
| Synthesis | Available only in the direct engine | **Synthesis contract** and ElevenLabs implementation |
| Cost and ceiling | `meter` in `apps/voice/src/call-session.ts` applies a price per leg (`engine.pricing`), writes to `usage_ledger` (including `model`, `cost_measured`, and `cost_estimated`), and checks `reachCeiling`. | Separate ledger rows for transcription, reasoning, and synthesis in each leg, using each component's price. |
| Spoken failure response | If the engine fails, it emits `engine_failed` and plays a `failureTone` because that engine can no longer speak. | Pipeline synthesis can still speak when transcription or reasoning fails. Play the spoken failure message. |

<a name="3-o-contrato"></a>

## 3. Contract

<a name="31-a-voz-speechsynthesizer-uma-peça-por-arquivo-em-packagesvoice-enginesrcsynthesizers"></a>

### 3.1 Synthesis: `SpeechSynthesizer`, one implementation file per component in `packages/voice-engine/src/synthesizers/`

Discover implementations by directory with `loadSynthesizers`, following `loadTranscribers` from
#245. Extend `fences/one-file-per-piece.test.ts` to cover the directory, and add Pipeline synthesis
to the list in `docs/doctrine/um-arquivo-por-peca.md`.

```ts
export interface SynthesizerVoice {
  id: string;
  name: string;
  /** Provider-verified voice languages (for example `pt-BR`), or empty if undeclared. */
  languages: readonly string[];
  /** Provider-hosted sample. Playback uses no credit. */
  previewUrl?: string;
}

export type SynthesizerVoicesResult =
  | { ok: true; voices: SynthesizerVoice[] }
  | { ok: false; failure: BrainFailure; status: number | null };

/** Character-based pricing, as used by ElevenLabs. */
export interface SynthesizerPricing {
  centsPerThousandCharacters: number;
  source: string;
  checkedOn: string; // YYYY-MM-DD
}

export interface SpeechEvents {
  /** PCM16 mono at 8 kHz, as in `VoiceSessionEvents.audio`. */
  audio(pcm16_8k: Buffer): void;
  /** Characters converted to audio, used to truncate interrupted speech (part 4). */
  spoken(chars: number): void;
  /** Incremental usage and cost for text sent to the provider, including on `cancel`. */
  usage(usage: SpeechUsage): void; // { characters; costMicrocents?; estimated: true }
  /** Synthesis finished. This event does not follow `cancel`. */
  done(): void;
  error(error: Error): void;
}

export interface Speech {
  on<K extends keyof SpeechEvents>(event: K, handler: SpeechEvents[K]): void;
  /** Text chunks from the brain. `flush` forces generation for text already received. */
  push(text: string, options?: { flush?: boolean }): void;
  end(): void;
  /** Stop synthesis and discard unsent text. Text already sent still incurs a charge. */
  cancel(): void;
}

export interface SpeechSynthesizer {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  /** Use this model unless the caller chooses another. */
  defaultModel: string;
  /** Price for the default model. */
  pricing: SynthesizerPricing;
  /** Price for a model. `undefined` represents an unknown price. */
  pricingOf(model: string): SynthesizerPricing | undefined;
  keyless?: boolean;
  /** Panel link for obtaining the provider key. */
  keyUrl?: string;
  listVoices(apiKey: string, options?: KeyCheckOptions): Promise<SynthesizerVoicesResult>;
  checkKey(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
  /** Open a speech stream. Throw a `SynthesizerOpenError` with a defined reason. */
  speak(config: { voiceId: string; language: string; model?: string }, apiKey: string, options?: ConnectOptions): Promise<Speech>;
}
```

Calculate synthesis cost from characters sent times price. ElevenLabs streaming responses do not
report usage (source in section 7). Store `cost_estimated = true` until a live-account run compares
local character counts with the account's usage (part 1, item 7). If it matches, switch to `false`
in a separate PR with the measurement.

<a name="32-o-cérebro-conversa-brainchat-opcional"></a>

### 3.2 Optional streaming conversation through `Brain.chat`

```ts
/** Return opaque `providerState` unchanged. Gemini uses it for thought signatures (part 2c). */
export interface BrainToolCall { id: string; name: string; args: string; providerState?: string }

export interface BrainChatMessage { role: "system" | "user" | "assistant" | "tool"; content: string; toolCallId?: string; toolCalls?: BrainToolCall[] }

export interface BrainChatEvents {
  /** Reply text chunks as they arrive. */
  text(delta: string): void;
  /** Tool requested. The caller validates the `args` string with zod (convention 16). */
  toolCall(call: BrainToolCall): void;
  /** Exactly one usage event per sent request. `estimated` indicates usage not reported by the provider. */
  usage(usage: Usage, estimated: boolean): void;
  done(): void;
  error(failure: BrainFailure, status: number | null): void;
}

export interface BrainChat {
  on<K extends keyof BrainChatEvents>(event: K, handler: BrainChatEvents[K]): void;
  /** Abort the in-flight request. */
  cancel(): void;
}

// In Brain:
chat?(apiKey: string, request: { model: string; messages: BrainChatMessage[]; tools: ToolSpec[]; timeoutMs: number }, options: { fetch?: typeof fetch }): BrainChat;
```

**Account for each sent request** (part 2 adjustment, DESA-113). A dispatched request emits exactly
one `usage` before it finishes with `done` or `error`, or after `cancel`. When the provider reports
usage in the final chunk, set `estimated: false`. Otherwise, including interruption, timeout,
`cancel`, or no provider `usage`, use `estimated: true` and the Jev method (`deciders/jev.ts`): one
token per UTF-8 byte in sent `messages` and `tools`, and one per byte of received text, reasoning,
and `args`. An HTTP response outside 2xx is a refusal and yields `usage({}, false)`, as with Jev.
Accept `{}` with `false` as measured zero only when the final state is `error` with non-2xx status.
For `done`, `cancel`, or `error` with status 200 or `null`, it represents unmeasured cost, as in
Anthropic cache writes reported in #423. When totaling, interpret usage alongside the end state, as
R4's `brainCost` considers status. A request that never left the process (connection refused or
`cancel` on the same turn of `chat`) emits no `usage`. Send `stream_options.include_usage` to OpenAI
and DeepSeek, which document it. OpenRouter marks it obsolete and sends usage regardless.

`chat` is optional, like `classifyOutcome`. Exclude brains lacking it from Pipeline. Start with
OpenAI, OpenRouter, and DeepSeek, which accept `/chat/completions` with `stream: true` and `tools`,
through the common path in `brain-http.ts`. Anthropic joined in 2b and Gemini in 2c. Part 2b split
the transport (`chatTransport`: request, timeout, SSE, a single `usage` event, and estimation) from
the format (`ChatFormat`: request body and parsing each `data:`). Anthropic uses the transport with
its Messages API format. Emit `toolCall` as soon as the tool payload is complete. A later `error`
after `toolCall` is still valid.

**Gemini and `providerState` (part 2c).** Gemini uses the shared transport with
`POST /v1beta/models/{model}:streamGenerateContent?alt=sse` and sends the key only in
`x-goog-api-key`. The source
(https://aistudio.google.com/docs/thought-signatures.md?generate-content=true, reviewed November 17,
2026) says "If you omit a `thought_signature` for the first `functionCall` part in any step of the
current turn, the request will fail with a 400 error". The signature is in the `functionCall` part
(the first in parallel calls) and must be returned "exactly as received". Add
`providerState?: string` to `toolCall` and `toolCalls[]`. Treat it as opaque and return it with the
original call in the next `assistant` message. OpenAI, OpenRouter, DeepSeek, and Anthropic do not
emit it and ignore it if present. Map fields as follows.
- Map `system` to `systemInstruction` with one part per message, preserving order.
- Map `assistant` to `role: "model"`, with one `functionCall` part per call and `thoughtSignature`
  on the same part. If the first `functionCall` in a step of the current turn has no `providerState`
  (history from another brain or brain changes mid-call), use `skip_thought_signature_validator`,
  which the source FAQ allows but calls "strongly discouraged". Keep real signatures when present.
- Group consecutive `tool` messages into one `user` message with one `functionResponse` per tool, in
  call order, after all calls. Interleaving yields 400. Take `name` from the call. For `response`,
  use `content` as-is if it is a JSON object and `{ result: content }` otherwise.
- Pass each `ToolSpec` JSON Schema as-is in `functionDeclarations[].parametersJsonSchema`
  (https://aistudio.google.com/api-reference/generate-content, reviewed November 17, 2026).
- On read, turn the `functionCall.args` object into text with `JSON.stringify`. This is the only
  exception to keeping arguments as received. When there is no `functionCall.id`, create one locally
  and keep it out of Gemini requests. Count `thought: true` parts only in estimated output. Use the
  last `usageMetadata` and add `candidatesTokenCount` and `thoughtsTokenCount` for output. `STOP`
  and `MAX_TOKENS` end in `done`. Other `finishReason` values (including blocked output, malformed
  calls, or missing signature) and `promptFeedback.blockReason` produce
  `error("unexpected_response", 200)`.

<a name="33-o-motor-packagesvoice-enginesrcenginespipelinets-desde-a-fatia-5b-1-antes-srcpipeline-enginets"></a>

### 3.3 Engine: `packages/voice-engine/src/engines/pipeline.ts` (from part 5b-1, previously `src/pipeline-engine.ts`)

Implement `VoiceEngine` with `id: "pipeline"`. Keep it outside `engines/` until part 5 (DESA-418
decision B). `loadEngines()` and the panel offer everything in that directory, and the pipeline must
stay hidden until the selection UI exists. `call-session.ts` opens it through
`createPipelineEngine()` for an agent with `agents.pipeline` set. `connect` receives
`VoiceSessionConfig`, the selection `{ transcriber, brain, model, synthesizer, voiceId }`, and the
keys for each component. Reuse encrypted keys: `brain.<id>.api_key` (R4), the transcriber's key (R12
part 4), and `synthesizer.<id>.api_key` (part 1b), under convention 12. Part 3 decides how to pass
them without expanding `connect` for every engine. The suggested approach is a
`PipelineConnectOptions` only the pipeline reads.

Turn lifecycle

1. Send caller audio to the transcriber. Emit `callerActivity({ words: true })` for a new text
   segment.
2. A transcriber `final` segment closes the turn. Otherwise use the R11 silence guard through
   `closeCallerTurn`, asking the transcriber to close or falling back to the last partial segment.
3. Send the final utterance to `chat` with history, instructions, and tools.
4. Send each text segment straight to speech synthesis with `push` and `flush` at sentence
   boundaries. Start speaking before the full reply arrives.
5. Emit `toolCall` for a tool request. Receive the result through `sendToolResult` and open another
   brain request. V1 includes no waiting phrase while the tool runs.
6. Route `say(text)` directly to synthesis without a brain request.
7. Handle `guide(text)` (R6) by passing a `system` message on the next brain request.

**Per-component cost.** Add an optional event to `VoiceSessionEvents`.

```ts
/** Component engines only. Incremental use with cost based on that component's pricing. */
pieceUsage(line: { piece: "transcriber" | "brain" | "synthesizer"; id: string; model?: string; usage: Usage; characters?: number; costMicrocents?: number; estimated: boolean }): void;
```

An absent `costMicrocents` means unmeasured cost for a component without a known price. If the brain
ends without usage (the `{}` outside an HTTP refusal, as for Anthropic cache writes), estimate using
the known price and bytes sent and received (one token per byte, following Jev) and set
`estimated: true`. For an HTTP refusal, `{}` represents measured zero.

In `call-session.ts`, write a `usage_ledger` row for each component event through `chargePiece`.
Include `engine` as `<component>:<id>` (following `transcriber:<id>` from #245), `model`,
`cost_microcents`, `cost_estimated`, and `cost_measured` (false when `costMicrocents` is absent).
Count each row toward the ceiling, as with filtering and analysis. Include rows arriving after
`closed`, such as a brain cancelled at the end. Engines without `pieceUsage` keep using `usage`.

Store component choices in `agents.pipeline` (part 3). The session discovers them with
`loadTranscribers`, `loadBrains`, and `loadSynthesizers` on the first pipeline call. Use
organization keys (`transcriber.`, `brain.`, and `synthesizer.<id>.api_key`) and brain pricing from
`brain.<id>.models`. An absent component, brain without `chat`, or absent key yields `call_refused`
with `piece`. Return any opening cost, such as a phrase synthesized before another component
refused, in `PipelineOpenError` and put it in the ledger for the attempt.

**Cost ceiling.** The existing `reachCeiling` triggers a farewell. In the pipeline, synthesis would
generate a new charge. Pre-synthesize fixed phrases at open and keep them in memory:
`FAREWELL.costCeiling`, the failure speech from 3.4, and `costCeilingTransfer` only for legs that
can transfer. A transfer promise follows `transferOnFailure`: the agent has `transfer_to_e164`, the
channel supports transfer, and the leg is not returning from a transfer. Otherwise play the
non-transfer version and avoid preparing extra speech (part 4, end of 3c-2). At the ceiling, play
the prepared audio at no additional cost. Record its synthesis cost even when the session never
reaches the call. A returning transfer or handoff that finishes opening during or after hang-up
emits that cost on close, and the session records it even after `call_ended`. Omit measured-zero
rows for components such as a transcriber that processed nothing. Use a process cache keyed by organization, synthesizer, voice, model, and text, avoiding another charge for that organization when the same phrase and voice
recur. Organizations never share cached phrases or costs, even for the same `voiceId`. Check the
organization's voice key on each call even if every phrase is cached. A refused key still aborts
opening. Supply both farewell variants through `PipelineConnectOptions.fixedSpeech`. `reachCeiling`
uses `say` with the same text and the engine plays the prepared audio without a new synthesis
request.

**Opening timings (3c-1).** Once per pipeline call, include `opening` in `call_answered`:
`{ transcriberMs, fixedSpeechMs, keyCheckMs, fixedSpeech, fromCache, totalMs }`, in milliseconds
from the session's `Clock` (`PipelineConnectOptions.clock`). Open transcription (which tests its
key) and prepare speech concurrently. With no cached phrases, synthesis itself tests the voice key
(`keyCheckMs: null`). If any phrase is cached, run `checkKey` in parallel and report its time in
`keyCheckMs`. This is the extra request raised by the #390 reviewer. The brain key is proved on its
first request. A returning leg or handoff opens a new session and produces no additional timing
record. Without `clock`, omit the record. Actual provider timing remains unmeasured without keys
(section 6.1), and tests verify arithmetic with a fake clock.

**Worst-case cost before each brain request (3b-2).** Set `BrainChatRequest.maxTokens` to
`PIPELINE_BRAIN_MAX_TOKENS` (4,096) for all `chat` requests. Map it to `max_completion_tokens` on
OpenAI, `max_tokens` on DeepSeek, OpenRouter, and Anthropic (replacing the fixed 16,000 for `chat`
only), and `generationConfig.maxOutputTokens` on Gemini. Leave the body for `completeJson` (analysis
and outcomes) as it is. Before each request, including after a tool, price estimated input (one
token per byte of outgoing `messages` and `tools`, following Jev) plus `maxTokens`. Compare against
`PipelineConnectOptions.ceiling` from the session (ceiling minus accrued call cost in microcents,
unrounded). If exceeded, skip the request and play the prepared ceiling farewell as for
`reachCeiling`. Emit `cost_ceiling_reached` with `brainWorstCase: true` and
`brainWorstCaseMicrocents`. This covers the R12 issue of an in-flight reservation exceeding the
worst case. When no ceiling is set, skip the check. The provider field names and effects of a
4,096-token cap on live answers were unmeasured.

**Unpriced component (3b-2).** Reject opening a pipeline when any component lacks a known price,
even without a ceiling. This includes a brain model without a price in `brain.<id>.models` and voice
without `pricingOf` for the chosen model (the selection uses `defaultModel`). Unknown cost leaves
the ledger incomplete and prevents reliable enforcement of a configured ceiling. Transcription
requires `pricing`. Use `call_refused` with `piece`, `pieceId`, `model`, and
`pipeline_piece_unpriced` as both refusal and end reason. Add timeline text in all three languages
and a line in `diagnostico.md` in both skill copies. Keep this reason outside `KEY_CHECK_RESULTS`,
like `brain_unmeasured_without_ceiling`, because it concerns price. Existing installations have a
null selection. In part 5 the panel offers only priced models and voices, with refusal as a
safeguard. With a ceiling and unknown brain price, the engine also skips the request because it
cannot check the worst case.

<a name="34-a-falha-antipadrão-15"></a>

### 3.4 Failure path (antipattern 15)

| Failing component | What the caller hears | Panel event |
|---|---|---|
| Synthesis at open | The failure tone (existing `call_refused`/`engine_refused` path) | `call_refused`, with `detail` identifying synthesis |
| Synthesis during the call | Pre-synthesized failure message followed by the failure tone, without requiring working synthesis | `engine_failed` with `piece: "synthesizer"` and a defined reason code |
| Transcription at open | Failure tone | `call_refused` with `piece: "transcriber"` and reason |
| Transcription during the call (`closed`) | Pre-synthesized failure message, as with synthesis. It does not depend on an open synthesis request. | `engine_failed` with `piece: "transcriber"` and the last typed `error` reason, if present |
| Transcription `error` without `closed` | No additional audio. The conversation continues. | `pipeline_turn_failed` with `piece: "transcriber"` and reason |
| One brain request fails (timeout, 5xx, or 429) | Ask the caller to repeat after saying the agent could not respond. Continue the conversation. | `pipeline_turn_failed` with `piece: "brain"` and reason |
| Two consecutive brain failures | Spoken failure message | `engine_failed` with `piece: "brain"` |

Use fixed failure speech in the `FAREWELL` style. Explain that a technical issue prevents continuing
and invite the caller to try again in a few minutes. If `transfer_to_e164` is configured, the
channel supports transfer, and the leg is not returning from transfer, play the pre-synthesized
transfer message instead. It explains the problem and says the caller will be transferred to a
teammate. Then transfer. Request the transfer phrase through `connect` (`transferOnFailure`) and
synthesize it in place of the failure speech, using the organization cache. Count its cost in the
ledger and ceiling. Without `transfer_to_e164` or transfer support, or on a returning leg,
synthesize neither it nor the ceiling farewell that promises a transfer (part 4, end of 3c-2). Under
`StreamingTranscriptionEvents`, `error` alone does not end the session. Only `closed` does. Events
include `piece`, `pieceId`, and `detail` with a code from `KEY_CHECK_RESULTS`. Keep provider text in
logs only. Include timeline copy in all three languages. CI rejects codes with missing copy.

<a name="35-a-latência-orçamento-e-como-medir"></a>

### 3.5 Latency budget and measurement

Measure from the end of caller speech to the first agent audio sample delivered to the transport.
Convert the final transcription segment's `endMs` into pipeline clock time. If `endMs` is missing,
use final-segment arrival time and set `endFromArrival: true`.

Emit `pipeline_turn_latency` per turn with
`{ endpointMs, brainFirstTextMs, voiceFirstAudioMs, totalMs, endFromArrival }`. `endpointMs` runs
from the end of speech to the final segment. `brainFirstTextMs` runs from request to first text.
`voiceFirstAudioMs` runs from first `push` to first audio. Use the session `Clock` (convention 10).

In 3c-1, the engine measures with the `Clock` injected by the session through
`PipelineConnectOptions.clock`. The engine emits `pipelineTurnLatency`, and the session records
`pipeline_turn_latency` in `call_events` with timing values, `tool`, and after a handoff, `agentId`.
Start the transcriber stream clock at the first audio sent to it. When a provider's `endMs` would be
after the segment arrives, use arrival with `endFromArrival` and avoid negative time. On forced turn
close (`closeCallerTurn`), use the last partial's `endMs` and the time of closure as arrival.
- Emit once per answered turn on the first reply audio delivered to transport. Later audio in the
  response emits no second event.
- **Turn with a tool.** Emit once, using the origin of the text that produced the first audio (part
  3c-2). Set `tool: true` if that text came from the brain request after running a tool. `totalMs`
  includes the tool and `brainFirstTextMs` measures that request. If the brain speaks first, before
  requesting a tool, use `tool: false` and measure `totalMs` up to that first audio. The budget
  below excludes tools. Part 5 separates results by `tool`.
- Omit a turn with no reply audio: a brain failure (asking to repeat does not count), a ceiling
  refusal, an empty reply, or a call ending before audio begins.
- Continue emitting existing `turn_latency` once per call (`turn-latency.ts`), including pipeline
  calls.
- Show each turn in the timeline in all three languages and the opening timing on the call detail
  (section 3.3).

**Per-turn p95 budget, excluding tools**

| Stage | Budget | Source |
|---|---|---|
| End of speech to final segment | 700 ms | R12 threshold (spec #198) |
| Brain request to first text | 800 ms | **Target, unmeasured.** The part 2 benchmark (`scripts/bancada-de-voz/cerebro-primeiro-texto.ts`) includes Anthropic since 2b. On November 17 it ran without any of `BANCADA_OPENAI_API_KEY`, `BANCADA_OPENROUTER_API_KEY`, `BANCADA_DEEPSEEK_API_KEY`, or `BANCADA_ANTHROPIC_API_KEY`. |
| First text to first synthesized audio | 400 ms | **Target, unmeasured.** Part 1 benchmarks it. |
| Transport and buffering | 100 ms | 20 ms frame plus output queue |
| **Total p95** | **2 000 ms** | Sum. **p50 target: 1,200 ms** |

These targets require verification. Parts 1 and 2 measure individual stages, and part 6 measures
end-to-end delay on a call and reports it here and in the PR. Above 2,000 ms at p95, let the
operator choose the combination after showing its measured timing in the agent panel. The design's
example uses a response of 2.4 s in recent calls. A combination that makes conversation too slow
without disclosing the measured delay fails acceptance.

<a name="4-as-fatias"></a>

## 4. Implementation parts

Keep each part small enough to review in one sitting and start when its track is available. Parts
1a, 1b, and 2 can proceed independently of R12.

<a name="fatia-1a-a-voz-atrás-de-uma-interface-elevenlabs-e-simulada-não-espera-a-r12"></a>

### Part 1a. Synthesis interface, ElevenLabs, and simulation (independent of R12)

**Files.** `packages/voice-engine/src/types.ts` (section 3.1 contract), `synthesizers/simulated.ts`,
`synthesizers/elevenlabs.ts`, `load.ts` (`loadSynthesizers`), `fences/one-file-per-piece.test.ts`,
`docs/doctrine/um-arquivo-por-peca.md` (one line), `synthesis.ts` (`prepareFixedSpeech`),
`testing/fake-provider.ts` (record headers and `rejectUpgrade`),
`scripts/bancada-de-voz/sintetizador.ts` (Piper already owns `voz.ts`, #201), and a fragment. This
part requires no migration, panel, or changes to `call-session.ts`. Updated November 17 following
#393 findings.

Acceptance checks
1. In `elevenlabs.ts`, open `wss://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream-input` with
   key header `xi-api-key`, `model_id`, and `output_format=pcm_8000`. Keep PCM16 mono at 8 kHz
   without resampling. With a mock server (`testing/fake-provider.ts`), test opening, text chunks,
   `flush`, `isFinal`, mid-stream `cancel`, mapping 401/402/429 to fixed codes, and the opening
   timeout.
2. `listVoices` reads paginated `GET /v2/voices` (`page_size` ≤ 100, `next_page_token`, `has_more`)
   and validates each voice with zod (convention 16). Skip invalid entries and return the remaining
   list. Read `languages` from `verified_languages[].locale` or `.language`.
3. `checkKey` uses the lowest-cost call that verifies the key without synthesis. The developer
   records the source and date in the file header.
4. Store pricing by model in the file with `source` and `checkedOn`. Default to `eleven_flash_v2_5`.
   A model absent from the table has no known price, as in R4.
5. Compute `characters × centsPerThousandCharacters / 1000` in microcents with `estimated: true`.
   Test that `cancel` still charges already-sent characters.
6. Use `prepareFixedSpeech(synth, voice, texts)` for the failure message and ceiling farewells,
   using the cache key in section 3.3 including organization. Test that the second call in the same
   organization with the same voice reuses the result, a different voice synthesizes again, and two
   organizations with the same `voiceId` each synthesize and pay separately. A rejected key must
   still block opening with a populated cache. Failure to prepare speech must refuse opening.
   Updated November 17 after the #393 review.
7. Benchmark in `scripts/bancada-de-voz/sintetizador.ts` outside CI, following `orcamento.ts`.
   Measure first `push` to first audio (p50/p95 from 30 short Brazilian Portuguese phrases). Compare
   the local count to the account use before and after the benchmark (`character_count` if exposed
   in subscription data, to be verified and reported by the developer). Run only under the key and
   spending cap from section 6.1. With no key, mark the result unmeasured in the PR and proceed with
   the mock-server tests.
8. The `keyless` simulation emits a short tone per character without contacting a network, for tests
   in parts 3 through 5.

Acceptance fails if interrupted speech is recorded as free or pricing lacks a source and date.

<a name="fatia-1b-credencial-e-vozes-na-tela-não-espera-a-r12"></a>

### Part 1b. Credentials and voices in the panel (independent of R12)

Add `api/v1/synthesizers/[id]/key` to encrypt, test, and remove a key with confirmation naming the
provider. Add `api/v1/synthesizers/[id]/voices` to list voices from the provider without storing
audio. Put Voice under Settings → Artificial intelligence next to Brains. Show the key result,
voices with language, and sample (`previewUrl`, which uses no credits). Add text in all three
languages. Use `synthesizer.<id>.api_key` in `settings` without a migration. The operator pastes a
key, sees acceptance or a reason, finds Brazilian Portuguese voices first, and can listen to a
sample. The panel never receives the key back. Part 1b includes the ElevenLabs data disclosure in
section 9.1.
- Require confirmation that names the provider before saving the key, using the text in section 9.1.
  Store who confirmed and when in `synthesizer.elevenlabs.consent` (`{ userId, confirmedAt }` in
  organization-scoped `settings`). Verify that the route refuses missing confirmation with 422.
- Show the retention and data location disclosed by ElevenLabs (DESA-103 option A, November 17, see
  9.1). Text remains in provider history until the generation or account is deleted, then in backups
  for up to 30 days. Debugging and moderation logs have no stated period. Storage is in the United
  States. The processing location remains undisclosed (`processingLocation: undeclared`). Test that
  the only country named refers to storage, with source address and date, and that saving the key
  leaves the disclosure visible.
- Before shipping this part, record each URL, date, and supporting excerpt in the three language
  versions of `docs/guides/voz.md` (see ElevenLabs retention in section 7). The provider's
  zero-retention mode is Enterprise only. If the provider page changed by release, update the guide
  and the warning and record the change in the PR.
- In the same transaction, append a `synthesizer_provider_confirmed` receipt to
  `organization_events`, following `analyst_provider_confirmed` (#386). Include `actor_user_id` and
  `{ synthesizerId, provider, confirmedByName }` with the name at the time. Add the type to
  `ORG_EVENT_KINDS` in `packages/core` without a migration and show the entry in the three language
  versions of Privacy history. The receipt is append-only. `settings` stores whether the current key
  is confirmed, and the receipt preserves who confirmed and when after the person leaves or the key
  is removed. Updated November 17 after the #390 review. Test receipt creation with name and without
  email, no new receipt when the same key is retested, confirmation removed from `settings` but
  receipt retained when deleting the key, and no receipt on an unconfirmed save (422).
- Remove the current confirmation when removing the key. A new key requires a new confirmation and
  receipt.
The remaining 1a test that checks close code 1000 after `end()` moved to DESA-104 (#407). The PR
quotes the project owner's DESA-103 answer ("pode seguir com sua recomendação", November 17, 17:11Z) and the
verifier checks it. Scope: `apps/panel` for `api/v1/synthesizers/[id]/key` and `voices`, Voice in
`settings`, Privacy history and `i18n`; `packages/core/src/types.ts` (`ORG_EVENT_KINDS`); optionally
`packages/voice-engine/src/synthesizers/` to list voices; and `docs/guides/voz.md`. This part
requires no migration or edits in `apps/voice` or `call-session.ts`.

<a name="fatia-2-o-cérebro-conversa-em-streaming-com-ferramentas-não-espera-a-r12"></a>

### Part 2. Streaming conversation and tools (independent of R12)

Add `Brain.chat` (3.2) in `brain.ts` with common code in `brain-http.ts` for OpenAI, OpenRouter, and
DeepSeek: SSE from `/chat/completions` with `stream: true`, `tools`, and
`stream_options.include_usage` where documented. Use a mock server to test text chunks, assembling
`tool_calls` from deltas, usage on the last chunk, abort on `cancel`, timeout, and structured
refusal reasons. Benchmark request to first text (p50/p95 of 30 short requests) with existing R4
keys. Without keys, report unmeasured. Acceptance fails for tool arguments accepted without zod or
zero cost when usage is absent. Estimate in that case and set `cost_estimated` as in R12.

<a name="fatia-3-o-motor-pipeline-pelo-caminho-simulado-sobre-o-245-que-entra-antes"></a>

### Part 3. Simulated pipeline (after #245)

Connect the transcriber, brain, and voice in `engines/pipeline.ts` (3.3). Add nullable
`agents.pipeline jsonb` through a migration with
`{ transcriber, brain, model, synthesizer, voiceId }` and a current UTC timestamp from
`date -u +%Y%m%dT%H%M%S`. Add `pieceUsage` in `meter`, component failure handling (3.4), and
`pipeline_turn_latency` to `call-session.ts`. Until part 5 the engine stays in
`src/pipeline-engine.ts` (3.3).

Part 3 was split into **3a** (injected components without database, #567), **3b-1** (column, session
assembly, separate cost rows, prepared farewells, component failures in the panel, and nonfatal
transcriber `error`), **3b-2** (DESA-425, worst case before each brain request using `maxTokens` and
rejection of unpriced components in 3.3), and **3c** (`pipeline_turn_latency`, opening timing, and
the race on returning from transfer). **3c-1** shipped in DESA-427 with `pipeline_turn_latency`,
opening timing, DESA-421 L1, and both DESA-426 notes. **3c-2** shipped in DESA-430 with the
return-leg race fix, prepared transfer message when a component fails with `transfer_to_e164` (3.4),
`tool` flag semantics (3.5), and DESA-428 notes. Those parts completed 3. During transfer, if the
call ends while return-leg components are opening or immediately afterward, close any opened
component. None remains alive after `call_ended`, and no post-end recording or new synthesis starts.
Database tests cover four event orders. An end-to-end test uses simulated transcription and voice
with a mock brain, a mid-call tool, three ledger rows, and ceiling playback from prepared speech.
Existing installations without `agents.pipeline` behave as before. After 20 s without activity, an
open ElevenLabs stream ends at `inactivity_timeout` with `error`. Decide and test whether to open it
only when brain text begins or to handle that `error` as a regular end. Per section 3.3 and #390
review, check the organization's key on each opening even with a full cache. Measure the extra
request in 3.5 or show when the synthesis itself proves the key. In 3c-1, fresh synthesis proved the
key, cached speech triggered a separate check, and `call_answered` records its duration. Real
timings remain unmeasured without a key.

<a name="fatia-4-interrupção"></a>

### Part 4. Interruption

If caller speech arrives during agent audio (`callerActivity` with `words: true`, or partial text),
invoke `speech.cancel()`, `chat.cancel()`, and emit `interrupted`. Record only the already delivered
agent speech (`spoken`) in history and transcript. In `listeningEnvironment: "noisy"`, require text,
following R11. Tests verify the cutoff, charges for text already sent, and the truncated reply in
the next brain request.

**Implemented behavior (DESA-432)**

- Interrupt a brain reply only while it is first in the output queue and still generating or
  delivering audio. `say` speech (greeting, silence guard, repeat request, and farewells) and
  prepared speech play through. A prepared phrase queued behind a cancelled reply still plays.
  Caller speech alone does not interrupt prepared speech.
- **Trigger on new transcription text**, partial or final, through
  `callerActivity({ words: true })`. The transcriber sends no speech-start signal. Both listening
  environments use the same text-only interruption rule.
- Cut the reply at the `spoken` text of audio already delivered to the consumer, excluding queued
  audio's `spoken` value. Count Unicode code points and trim trailing space. Store the truncated
  assistant message with any tool calls in history. If neither speech nor tool calls remain, remove
  the message. Cancel the open request and truncate anything already generated the same way.
- `closed` follows any final transcript update: write agent speech when audio finishes or when it is
  cut short by an interruption or session end. Before this part, the transcript updated when the
  brain request ended, even while audio was still playing. The panel may therefore show speech
  before a tool after `tool_called`, or speech produced before a failure after the repeat prompt.
- Synthesis charges on `push`, so text sent before `cancel` counts in the ledger and ceiling. Text
  waiting for synthesis to open was never sent and costs nothing. The cancelled brain request emits
  estimated usage per 3.2, counted in the ledger and ceiling.
- **Interruption while a tool runs.** Truncate pre-tool speech and allow the tool to finish. Put its
  result in history without immediately reopening the brain. The next request waits for the caller's
  new final turn, or a guard close using its partial text, and includes the result and truncated
  earlier reply.
- **Unmeasured behavior.** The pipeline tracks generation and delivery to the transport. If a real
  voice is faster than real time and the full reply has reached the transport but is still playing,
  interruption cannot stop it there. The cutoff can count unplayed audio as heard. Part 6 measures
  and can use transport `played(ms)`, which Asterisk already tracks. Other unmeasured issues are
  echo transcribed as caller speech and how ElevenLabs `alignment` compares with our `spoken`
  counts.

<a name="fatia-5-a-tela-do-agente"></a>

### Part 5. Agent settings

Add Pipeline to the agent engine selector. When selected, offer transcription, brain and model (R4
entries with `chat`), and voice (from 1b with sample). Show cost per component in call detail and
Costs. Display recent p50 latency from `pipeline_turn_latency` next to the selection, with a warning
above the target. Cover browser calls (decision 0008). Move the engine from `src/pipeline-engine.ts`
to `engines/pipeline.ts` with `default` once `agents.pipeline` can be saved. Cover simulated
execution in CI's first-use check. Near an off-server transcription or synthesis option, repeat the
section 9.1 notice with confirmation status, person, and time. Reject save when a component has a
`processingLocation` other than `this-server` without recorded confirmation. Return 422 with a
reason the panel can display, and verify through the API.

**5a. Server without panel (DESA-434).** `POST` and `PATCH /api/v1/agents` accept `pipeline` or
`null`. Share validation with the session through `pipelineChoice` in
`packages/voice-engine/src/pipeline-choice.ts`. `requirePipeline` in
`apps/panel/src/server/pipeline.ts` rejects with 422 and the component in `detail`. Reasons are
`pipeline_piece_unknown` (absent from discovery), `pipeline_piece_test_only` (simulated component,
allowed only with `ServerDeps.simulatedPieces` in tests), `pipeline_brain_cannot_chat`,
`pipeline_piece_unpriced` (as at opening, via `pricePipeline`), and `pipeline_piece_unconfirmed`
(section 9.1, synthesis without `synthesizer.<id>.consent`, and all external transcribers until R12
covers them). Saving another field does not rewrite the selection. Saving `pipeline` leaves `engine`
untouched. When the column is populated, use pipeline for ordinary calls and the saved script
`engine` for simulated calls. When null, use `engine` as before. Invalid data manually inserted in
the column refuses the call with a reason and does not fall back. The engine in
`engines/pipeline.ts`, tool discovery list, panel, preview, itemized cost and latency belong to 5b
and 5c.

**5b-1. Agent screen with Pipeline disabled (DESA-436).** Move the engine to `engines/pipeline.ts`
with `default` and `assembled`. Define `PipelineEngine` and `isPipelineEngine` in `types.ts`. The
session discovers the engine with `loadEngines()` without importing that file. Keep the engine out
of the package index, since `one-file-per-piece` rejects an index importing two components by name.
`/api/v1/engines` returns the new entry with `assembled: true` and
`unavailable: { reason: "no_live_transcriber" }` until a real transcriber is discovered. Other
engines gain no new fields. The agent route and `engine.default` reject saving Pipeline as `engine`.
A hand-written `engine = 'pipeline'` is refused by the session before opening anything. Each
pipeline call checks the key and section 9.1 confirmation of off-server synthesis
(`synthesizer.<id>.consent`). If missing, emit `call_refused` with `pipeline_piece_unconfirmed` and
the component before any component opens. This reason stays outside `KEY_CHECK_RESULTS`, like
unknown pricing. The Engine field shows Pipeline disabled with a reason. New agents cannot default
to it. Show the read-only Pipeline choices with no save behavior: unavailable transcription, a brain
supporting `chat` with accepted key and a priced model (`pricedBrainModels`, same rule as
`pricePipeline`), and ElevenLabs account voices retrieved through 1b. Label the provider and offer
Listen from 1a to play the `previewUrl` with `preload="none"`. If the browser rejects `play()`, show
the error. Show section 9.1 disclosures and confirmation status beside synthesis and transcription.
Link the ElevenLabs entry in the Voice field to this block. Part 5b-2 adds browser calling and
first-use simulated CI. Part 5c adds cost by component and latency in settings.

**5b-2. Browser calling and first-use CI through simulation (DESA-442).** For browser calls
(decision 0008) with `agents.pipeline` populated, the invitation request (`POST /calls/web` in
`apps/voice/src/web-calls.ts`) skips `engine` checks for simulation, installation, and key. Create
the row with `engine = 'pipeline'` and let `startCallSession` open the engine as for a phone call.
Reuse refusals (`call_refused` with component and reason, including absent key, price, or section
9.1 confirmation, before opening anything), ceiling, and per-component accounting. A separate
browser opening path could bypass those rules. With a null column, use `engine` as before and reject
a simulated-engine agent before opening the microphone. Share the `usesPipeline` condition with the
session. Talk to the agent still follows the saved `engine` and Pipeline remains disabled on the
agent form. Tests in `web-calls-pipeline.db.test.ts` use a real WebSocket, discovered simulated
transcription and synthesis, and a mock OpenAI brain. The pipeline engine is in the server engine
map using the test `fetch`. Compare the refusal with a phone call to the same agent. First-use CI
uses the `simulated-call` job (`apps/voice/src/simulated-call.db.test.ts`): a trunk call to an agent
with simulated components, greeting, brain turn, `end_call`, and the three component ledger rows.
The saved `engine` is the script simulator, so falling back would show a different ledger row. The
workflow already runs this file. Only tests enable `ServerDeps.simulatedPieces`; a panel built from
environment does not set it and nothing else writes it
(`apps/panel/src/server/simulated-pieces.test.ts`). Installed voice processes still discover
simulated transcriber and synthesizer components. Until 5c, only the panel refused writing them, so
5c adds a session check. Browser coverage in `pipeline-block.spec.ts` verifies DESA-437 notes:
Listen failures from a sample 404 or browser-rejected `play()` and saving a PATCH without
`pipeline`.

**5c commit 1. Findings from 5b-2 (DESA-443 review, DESA-444).** In `call-session.ts`, reject a
`simulated` transcriber or synthesizer before loading keys or opening any component, with the same
`pipeline_piece_test_only` and component as the panel's 422. Only tests enable `simulatedPieces`
through `VoiceServerDeps` and `CallSessionDeps`. Manually inserting the selection cannot bypass this
check. The reason is outside `KEY_CHECK_RESULTS`, has timeline text in all three languages, and a
line in both copies of the skill's `diagnostico.md`. After a tool ends a call (`end_call` or
transfer), skip returning its result to the pipeline. Doing so would reopen the brain, only to
cancel the request and record an estimated charge. Send the `end_call` farewell directly to the
voice via `wrapUp`, with only the answered request in the ledger. A direct engine still receives the
result and says goodbye. Add a browser call test for the worst-case check from 3b-2: a 1-cent cap
prevents the request from being sent.

**5c. Cost per component and latency (DESA-444).** Call detail (`GET /calls/{id}`) returns
`costByPiece` in transcription, brain, and synthesis order. Include ID, discovered name, model when
exactly one was used, cost, and unmeasured and estimated counts. Include it only for a pipeline call
(`calls.engine = 'pipeline'` or a handoff with `engine: 'pipeline'`). Direct engines return an empty
list. A component with `lines: 0` displays Not measured. Derive component rows from the agent's leg
through `agent_id`. Post-call outcome classification (R4) also uses `brain:<id>`, but has no agent
and stays outside the breakdown for every call. In Costs (`GET /system/costs`), mark component lines
with `piece`, display the component name, and show that it bills by usage in place of duration.
Exclude price source and date there, since brain prices come from the organization's list and
synthesis price varies by model. Direct engine R12 transcription (currently test-only, with the same
`transcriber:<id>` prefix) uses the same component name in Costs.

Get latency from `GET /agents/{id}/pipeline-latency`: median (`percentile_cont(0.5)`) of `totalMs`
in `pipeline_turn_latency` for the agent's last 20 calls with measurements. Attribute a turn to
event `agentId` after handoff or the call's agent otherwise. Show a separate median for tool turns
and explain it includes tool time. The 1,200 ms p50 target from 3.5 applies to turns without tools.
Warn above that target, and show No measurement yet when no turn was measured. Pipeline stays
disabled in Engine. The median groups by agent, so after a component change it can mix
configurations (the panel cannot yet save the selection). Do not display the p95 budget here.

<a name="fatia-6-o-ouvido-real-e-a-medida-de-ponta-a-ponta-espera-a-r12"></a>

### Part 6. Real transcription and end-to-end measurement (requires R12)

The transcriber chosen in R12 part 3 is discovered as a component and requires no engine changes.
For acceptance, record the real-call measurement from section 3.5 (30 turns and one tool) in the PR
and here.

**Before the real call, prevent acknowledgments from cutting the agent off.** The #573 reviewer
reported this on November 25 (comment 7171910478, tracked in DESA-397). Part 4 cuts the brain reply
on any new caller text, including "aham", "sim", and "tá" spoken merely to acknowledge listening.
Noisy mode already interrupts on text alone under R11, and acknowledgments arrive as text. Part 6
requires a rule verified in the benchmark.

- Candidate rules to compare by measurement
  - **Allowlist.** While agent audio from the brain is active, skip interruption if normalized
    partial or final text (lowercase, punctuation removed) contains only acknowledgment terms in the
    agent's language. Initial lists follow.
    - pt-BR: "aham", "uhum", "hum", "hã", "sim", "é", "tá", "certo", "ok", "isso", "entendi", "sei";
    - en: "uh-huh", "mhm", "hmm", "yeah", "yes", "ok", "okay", "right", "sure", "got it", "i see";
    - es: "ajá", "mhm", "sí", "vale", "claro", "ok", "entiendo", "ya".
    Keep "Não", "no", "espera", and "wait" out of the list. When a partial grows (for example "sim,
    mas…"), interrupt on the first word outside the list.
  - **Allowlist plus a minimum.** Require at least 2 words outside the list, or 1 outside the list
    and 600 ms of speech from the start of the segment.
  - A non-interrupting acknowledgment appears in the transcript and next brain request. It cannot
    open a request of its own.
- Compare the candidates in the R12 bench with narrowband audio (8 kHz) and the part 6 transcriber.
  - **Corpus for each language (pt-BR, en, es).** Record 40 turns with acknowledgments during
    replies of at least 4 s (individual and repeated terms) and 40 true interruptions, including
    phrases like "não, espera" and "mas eu queria outra coisa", a new question, and a number. Run
    the same recording without a rule (current behavior) and with each candidate.
  - Metrics per language and rule
    - False interruptions: acknowledgments that cut audio, out of 40.
    - Missed interruptions: intended interruptions without a cutoff, out of 40.
    - Added delay: p50 and p95 of time to `interrupted` under the new rule minus the baseline on the
      same audio.
  - **Proposed acceptance.** In all three languages, allow at most 2 false interruptions in 40, no
    missed interruptions, and at most 300 ms added latency at p95. Choose the simplest rule that
    passes. If none passes, return to the architect with the results before continuing part 6.
  - **Tests without the benchmark.** Cover all three language lists, immediate interruption for
    "não", and interruption on "mas" for "sim, mas". Check that an acknowledgment is transcribed
    without another request and that prepared speech and `say` remain uninterrupted.
  - Add the results, command, and date to the part 6 PR and this section.

**6a, part 1. Temporary OpenAI transcription (DESA-469, option B of DESA-398 decision 2).** The project owner's
November 26 request for a real ElevenLabs call does not wait for R12's final selection. Implement
`transcribers/openai.ts` with `StreamingTranscriber`. Use `gpt-4o-mini-transcribe`, as in OpenAI
Realtime, in a transcription-only session (`?intent=transcription`). Send 8 kHz μ-law with server
VAD (`server_vad`). Emit items in server close order. `endMs` is `audio_end_ms` minus the server's
trailing silence. Calculate cost for each `completed` from tokens or seconds, or use item duration
at the per-minute rate when `usage` is absent.
- Reuse the OpenAI Realtime key (`engine.openai-realtime.api_key`). Add optional `keySetting` and
  use `transcriberKeySettingOf` in `call-session.ts` and the panel. When absent, keep
  `transcriber.<id>.api_key`.
- Store section 9.1 confirmation in `transcriber.<id>.consent`, with an append-only receipt
  `transcriber_provider_confirmed` as in 1b. The notice tells the operator that callers' audio goes
  to OpenAI. Since there is no separate key to save, add
  `PUT|DELETE /api/v1/transcribers/{id}/consent` and a control in the Pipeline panel.
  `GET /api/v1/transcribers` shows key presence and who confirmed. Check confirmation on save in
  `requirePipeline` and at call opening. Use `pipeline_piece_unconfirmed` for transcription as well.
- Enable Pipeline for organizations with a real discovered transcriber and its key. Scope
  `unavailable` to the organization: `no_live_transcriber` if no real transcriber is discovered,
  `no_transcriber_key` if the key is absent, and `null` if both are available. The engine field then
  shows Pipeline as ready.
- This part leaves component selection in the panel for later. The block cannot save
  `agents.pipeline` yet, though the agent API can. See the question to the architect in DESA-469.
  The acknowledgment rule also goes in a later PR under the November 26 board rule of roughly 400
  lines per part.
- No requests to the real OpenAI provider used a key. The design has yet to verify `audio/pcmu` on a
  transcription session (the guide shows only 24 kHz `audio/pcm`, while the reference lists three
  formats), whether this model sends `delta` before `completed`, and the p95 endpoint delay against
  the R12 700 ms target. The actual per-minute ledger cost is unmeasured. Unlike the voice
  confirmation, transcription confirmation stays when its engine key is removed. Removing the key
  disables Pipeline with `no_transcriber_key`.

**6b. Pipeline and voice selection in the panel (DESA-474, after #597).** In Engine, enable Pipeline
when its components are ready (`pipelineMissing` in `agents/[id]/pipeline-pieces.ts`). The server
must have no `unavailable` reason, transcription needs a key and section 9.1 confirmation, a
conversational brain needs an accepted key, and synthesis needs a key and confirmation. Base it on
`requirePipeline` and use stricter per-component key checks. The server still validates voice
pricing with 422. When unavailable, show the missing-component reason (`transcriber_unconfirmed`,
`no_brain`, `no_voice`, or one of the two server reasons). Keep transcription, brain and priced
model, and voice in the agent draft. On each confirmed-account voice, show a Use in Pipeline control
next to Listen. With Pipeline selected, Save sends `pipeline` to the existing route and 5a
validation. Retain the prior `engine` because the API rejects saving Pipeline as `engine`. Switching
back sends `pipeline: null`. Send the selection in PATCH only if changed, so saving unrelated fields
neither rewrites it nor fails because someone cleared a confirmation. With no voice selected, show
the missing field and skip the request. Server refusals (`pipeline_*`) have messages in all three
languages using the component from `detail`. Label current transcription temporary under DESA-398
option B, in the transcriber choice and Engine while Pipeline is selected. The tabbed screen
(DESA-470) will move the block. Part 6b uses the current layout.

<a name="5-o-que-espera-a-r12"></a>

## 5. R12 dependencies

- **`StreamingTranscriber` contract on `main`.** DESA-398 says parts 3 to 5 proceed without the R12
  winner. #566 picks up #245 (DESA-409) and merges it to `main` alone with the feature disabled,
  under the rule 4 exception the project owner approved on November 25 in "2026-11-24 — motor em pipeline entra
  desligado antes da tela" (option A). No engine uses it and there are no database or panel changes.
  Pipeline part 3 starts from `main). R12 part 4 provides the measured winner.
- **Real transcription.** Part 6 waits for the R12 winner (700 ms p95 target for the final segment).
  At this point R12 depended on DESA-75 and Gemini credit. With no winner, the pipeline can be
  tested using simulation but cannot handle real calls.
- **DESA-13 decision on the first transcriber.** R12 benchmarking resolves the choice. Use the
  transcriber the architect measures as best for Portuguese with vocabulary.

<a name="6-pedidos-de-decisão-vão-ao-lote-do-líder"></a>

## 6. Decision requests for the lead's next batch

The architect owns both requests.

<a name="61-a-conta-e-a-chave-da-elevenlabs-para-a-bancada"></a>

### 6.1 ElevenLabs account and key for benchmarking

The `GOVERNANCE.md`-format request is in the DESA-13 comment. It covers an ElevenLabs account and
key under a spending cap for part 1a. Without a response, ship part 1a with Unmeasured status and
hold part 6 until measurement.

<a name="62-o-texto-e-o-áudio-da-ligação-que-saem-para-a-voz-e-para-a-transcrição"></a>

### 6.2 Call text and audio sent to synthesis and transcription

```markdown
## Decision: Apply the November 16 Jev conditions to pipeline synthesis and transcription?

**Decider.** Project owner.
**Waiting on this decision.** Part 1b (confirmation when saving a key) and part 5
(refuse saving an agent without confirmation). Parts 1a, 2, 3, and 4 can proceed.

### Options
- **A.** Apply the Jev conditions (R12 design, #198, Cost and consent) to each
  independently selected off-server component: ElevenLabs synthesis and transcription.
  Name the provider in the confirmation and record who agreed and when. Name a country
  only with a source and review retention beforehand. Keep R4 brain behavior without a
  new confirmation. Add one step to key entry, a retention guide for each provider, and
  one test per component.
- **B.** Apply the same conditions to the pipeline brain. This adds a confirmation absent
  for standalone R4 brains and direct engines (Gemini Live and OpenAI Realtime, which
  receive full call audio). Existing R4 brain use remains unaffected, because the
  confirmation would apply only to Pipeline.
- **C.** Display a notice without storing confirmation, as for R4 brains. ElevenLabs
  could receive generated text repeating name, address, and phone number without a
  record of who agreed, even though the Jev filter receives less data.

### Recommendation
Use A. Like Jev, synthesis and transcription are selected independently and process
caller data. Extending this to all brains raises a separate question about R4 and
the direct engines.

### If nobody responds in 5 days, use A

### Unmeasured
- The ElevenLabs retention policy had not been reviewed, along with zero-retention
  availability and pricing for standard accounts.
- Whether ElevenLabs states a processing country.
- Whether the R12 design (#198) already requires confirmation for transcription.
  Its rule says "nada sai do servidor sem o operador ligar e confirmar" (nothing
  leaves the server until the operator enables and confirms it), but provides
  confirmation wording only for Jev.
```

The project owner chose A on November 17 with DESA-103 (section 9.1).

<a name="7-fontes-conferidas-em-17112026"></a>

## 7. Sources reviewed November 17, 2026

- Streaming WebSocket:
  https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input
  (`wss://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream-input`, `xi-api-key` header, first
  message with `text: " "`, `flush`, close with `text: ""`, response with base64 `audio` and
  `isFinal`, optional character alignment, `inactivity_timeout` defaults to 20 with maximum 180).
  The page shows no character usage value in the response.
- Output formats: https://elevenlabs.io/docs/api-reference/text-to-speech/stream (includes
  `pcm_8000`, `ulaw_8000`, and `alaw_8000`). The WebSocket page does not list accepted values.
  Whether it accepts `pcm_8000` and produces signed 16-bit little-endian PCM was unverified. Part 1a
  checks it on an account or reports the gap.
- Voices: https://elevenlabs.io/docs/api-reference/voices/search (`GET /v2/voices`, `page_size` up
  to 100, `next_page_token`, `has_more`, `voice_id`, `name`, `category`, `verified_languages[]` with
  `language`, `model_id`, `locale`, and `preview_url`).
- Pricing: https://elevenlabs.io/pricing/api. Flash and Turbo cost USD 0.04 per thousand characters.
  V3 and Multilingual v2 cost USD 0.08 per thousand characters, across plans. The free plan includes
  20,000 Flash/Turbo characters per month. #393 and the #390 reviewer checked the price page HTML on
  November 17, 2026.
- **ElevenLabs retention** (developer review on November 17, 2026 at 15:50 UTC, DESA-101)
  - https://elevenlabs.io/docs/eleven-api/resources/zero-retention-mode: TTS text and audio remain
    in history by default. The API can delete generations, but "debugging and moderation logs may
    still retain data". After deletion, data can be "retained in backups for up to 30 days". Zero
    retention is an Enterprise feature.
  - https://elevenlabs.io/privacy-policy (updated October 9, 2026): retains data "for as long as you
    have an account with us" and states, "your personal information will be transferred to the
    United States for storage".
- Unverified items: ElevenLabs processing location, Terms of Service and DPA, commercial use or
  attribution on the free plan, Flash v2.5 latency for Brazilian Portuguese, and concurrent
  connections per plan.

<a name="8-o-que-fica-de-fora"></a>

## 8. Out of scope

- Waiting speech while a tool runs.
- Voice cloning and generating voices through the panel. The design lists existing account voices.
- Other voices (OpenAI TTS, Google, and local Piper). Each can ship later as one file in
  `synthesizers/`.
- Choosing an ElevenLabs region (`api.eu.residency...`). Keep `processingLocation` undeclared until
  there is a source.
- Persisting synthesized audio on disk or in the database. The cache is in memory within each
  process.

<a name="9-regras-de-produto"></a>

## 9. Product rules

- The engine is core, listed in `ROADMAP.md`. ElevenLabs is optional and appears as a choice only
  with a key.
- Pipeline uses the same call paths, ceilings, and outbound rules as other engines and introduces no
  mass dialing.
- Existing installations without `agents.pipeline` need no action. The operator provides the
  ElevenLabs key in the panel without SSH or environment variables.
- The project charges no fee and adds no telemetry. Providers selected by the operator bill usage,
  and calls enforce the existing spending ceilings.

<a name="91-o-dado-de-quem-ligou-que-sai-do-servidor"></a>

### 9.1 Caller data sent outside the server

Synthesis receives the text the agent speaks, including names, addresses, phone numbers, or times
the agent confirms. Speech recognition receives the caller's audio. These components are selected
separately from the brain, as with the Jev filter.

Apply the project owner's November 16 conditions for Jev (R12 design, #198, Cost and consent), already used in
the live analyst design ([`2026-11-17-analistas-ao-vivo.md`](2026-11-17-analistas-ao-vivo.md),
section 2.1). This is option A for request 6.2, which the project owner chose on November 17 in DESA-103.

- **Name the provider and list the data sent.** Explain that the agent's spoken text goes to
  ElevenLabs and may include what the caller said, such as a name, address, or phone number. Store
  who confirmed and when with a receipt in `organization_events` (part 1b). For transcription, say
  that callers' audio goes to the named provider.
- **Name a country only with a source.** Include the source URL and date. ElevenLabs has
  `processingLocation: undeclared`, and the panel says the provider has not disclosed a processing
  location. The October 9, 2026 privacy policy supports the US storage statement only. Label it
  accordingly.
- **Review data retention before shipping part 1b** and document it in `docs/guides/voz.md`. The
  provider page sets no time limit for text storage, so this went to the project owner (DESA-103), who chose A
  on November 17: offer ElevenLabs with the disclosure that history remains until deletion, backups
  may last 30 days, logs have no specified retention limit, and storage is in the US. Deleting
  generated speech after calls requires measurement and is not included in 1b.
- An absent key prevents external requests. With a key, require confirmation to save an agent with
  that component (part 5).
- Brain behavior follows R4 without additional confirmation, as in direct engines. Option B of
  request 6.2 would change it.
- R12 owns transcription confirmation. If #198 has not added it by part 6, add it there following
  1b.

Use synthetic text only in the part 1a benchmark, without personal data.

<a name="10-não-medido"></a>

## 10. Unmeasured

- All per-stage latency in section 3.5. Figures are targets and will be measured in 1a, 2, and 6.
- Whether local character counts match ElevenLabs account usage.
- Whether the WebSocket supports `pcm_8000` (section 7).
- Whether OpenRouter and DeepSeek `/chat/completions` with `stream: true` and `tools` behave like
  OpenAI. The R4 documentation review covered `completeJson` only.
- Conversation cost per minute in the pipeline. Part 6 calculates it using real ledger rows.
- Current false interruptions from acknowledgments and added delay under the part 6 rule. The
  thresholds of 2 in 40 and 300 ms are proposals without measurements. The bench uses synthetic
  audio. Whether synthetic acknowledgments transcribe like human speech is unverified.
- ElevenLabs processing country. The policy describes US storage only. The Terms of Service, DPA,
  and security page were not reviewed and might specify processing location or retention.
- Whether generations made through `stream-input` appear in account history, which could support
  deleting them after calls.
