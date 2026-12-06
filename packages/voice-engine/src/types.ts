import { isIP } from "node:net";
import { isPublicAddress, type Clock } from "@deskvoice/core";
import { z } from "zod";
import type { AnalysisGuess } from "./analysis";
import type { Brain, BrainFailure, BrainPrice } from "./brain";
import type { OutcomeGuess } from "./outcome";

/** Tool definition in the engine's format, with JSON Schema in `parameters`. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface VoiceSessionConfig {
  instructions: string;
  /** Opening phrase. When present, the agent speaks first. */
  greeting?: string;
  voiceId?: string;
  /** BCP 47, ex.: "pt-BR". */
  language: string;
  tools: ToolSpec[];
  /**
   * Names and terms that may come up in the call, validated by `checkVocabulary` in
   * `@deskvoice/core`. This is a recognition hint the provider may ignore. It does not guarantee
   * understanding. If empty or omitted, the request stays the same as before. The pipeline engine
   * (R5) reuses the field in its transcription service.
   */
  vocabulary?: readonly string[];
  /**
   * Caller environment. `noisy` tunes provider speech detection for background noise from
   * construction, music, or people talking. It avoids waiting for the noise to stop at the end of a
   * turn and reduces interruptions by noise. With `normal` or no value, the provider request stays
   * the same as before. These are starting settings (docs/specs/2026-11-14-ambiente-barulhento.md).
   * Their real effect is unmeasured.
   */
  listeningEnvironment?: ListeningEnvironment;
  /**
   * `text` uses the agent-test session (docs/specs/2026-11-21-testes-do-agente.md, 5.3). The caller
   * uses `sendUserText`, and the agent responds through `transcript` followed by `turnDone`, with
   * no audio. Requires `textMode` support. If unset, defaults to the regular `audio` call mode.
   */
  mode?: "audio" | "text";
}

/** Agent configuration for provider speech detection. `normal` preserves the usual behavior. */
export type ListeningEnvironment = "normal" | "noisy";

export interface Usage {
  seconds?: number;
  /**
   * Full-price input tokens. Includes audio tokens when the engine reports them separately,
   * otherwise all input.
   */
  inputTokens?: number;
  outputTokens?: number;
  /**
   * When reported separately: text input (instructions and tool results), cached input, and text
   * output.
   */
  textInputTokens?: number;
  cachedInputTokens?: number;
  textOutputTokens?: number;
}

/** Source of the caller end-of-turn measurement (`callerTurnEnded`). */
export type CallerTurnSource = "vad" | "transcript";

export interface VoiceSessionEvents {
  /** Agent speech, always 8 kHz mono PCM16, in chunks of any size. */
  audio(pcm16_8k: Buffer): void;
  transcript(turn: { speaker: "user" | "agent"; text: string }): void;
  toolCall(call: { id: string; name: string; args: unknown }): void;
  /**
   * The provider canceled these tool calls. Gemini sends `toolCallCancellation`, generally after
   * the caller interrupts. Do not send those results using `sendToolResult`.
   */
  toolCallCancelled(ids: string[]): void;
  /** The caller interrupted. Playback must drop audio that has not gone out yet. */
  interrupted(): void;
  /**
   * Signal that the caller is speaking, from provider speech-start detection or a new transcript
   * fragment. May occur multiple times per turn. It does not indicate the end of speech. The
   * silence guard needs this signal, and noise may cause a false signal. `words` is true for new
   * caller transcript text and false for speech-start detection only.
   */
  callerActivity(signal: { words: boolean }): void;
  /**
   * The caller's turn has ended as far as the engine knows. This is the baseline for turn latency.
   * The session uses its clock to measure from here to the first agent audio sent to the line. If
   * several signals arrive before a response, use the latest. Engines may omit this event, in which
   * case there is no measurement. `source` gives the origin. `vad`: the provider detected end of
   * speech (OpenAI, `input_audio_buffer.speech_stopped`). `transcript`: the provider gives no end
   * signal, so use the latest caller transcript fragment (Gemini). Transcription arrives after
   * speech actually ends, so this underestimates the caller's wait.
   */
  callerTurnEnded(signal: { source: CallerTurnSource }): void;
  /** Increment since the prior `usage` event. Cost tracking sums the events. */
  usage(usage: Usage): void;
  /** A fatal error is followed by `closed`. The session continues when only the error arrives. */
  error(error: Error): void;
  /**
   * The engine replaced the provider connection and resumed the conversation without ending the
   * session, after a warning or a disconnect. Informational only. Callers need take no action and
   * usage for the new connection continues through `usage`.
   */
  resumed(): void;
  /**
   * With `mode: "text"`, the agent response is complete and no tools are pending. This ends an
   * agent-test turn. Engines without `textMode` do not emit it.
   */
  turnDone(): void;
  /**
   * For engines with separate components, such as the pipeline (R5), reports a component usage
   * increment with its cost at that component's rate. An engine that omits it uses `usage` as
   * before.
   */
  pieceUsage(line: PieceUsageLine): void;
  /**
   * Usage for a separate model request made within the same engine session. The provider bills it
   * at that model's price, as with caller transcription in OpenAI Realtime (0.50.0 cold review,
   * item 3.4). Reports increments like `usage`. Engines with no separate model request do not emit
   * it.
   */
  sideUsage(line: SideUsageLine): void;
  /**
   * Pipeline only (R5, slice 3c-1): total time for an answered turn, emitted once when the first
   * response audio is delivered. A turn that never delivers audio does not emit it. Other engines
   * can omit it.
   */
  pipelineTurnLatency(latency: PipelineTurnLatency): void;
  /**
   * The engine discarded a caller transcript segment. It does not go in `transcript` or start a
   * turn. Currently applies only to vocabulary echo (with ambiguous audio, `gpt-4o-mini-transcribe`
   * can return its own `prompt`). Excludes the text and keeps reporting usage. Engines that do not
   * discard segments omit it.
   */
  transcriptDiscarded(discarded: TranscriptDiscarded): void;
  closed(reason: string): void;
}

/**
 * Pipeline turn latency in milliseconds on the call opener's `Clock` (section 3.5 of
 * `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`). Numeric values only, with no provider data.
 */
export interface PipelineTurnLatency {
  /**
   * Time from end of caller speech (`endMs` of the final segment on the pipeline clock) to arrival
   * of the final segment. `0` with `endFromArrival`.
   */
  endpointMs: number;
  /** From the brain request that produced the response's first text until that text arrived. */
  brainFirstTextMs: number;
  /**
   * From the first response `push` to the synthesizer until its first audio reaches the session
   * opener.
   */
  voiceFirstAudioMs: number;
  /**
   * From end of speech until the session opener receives the first audio of the response, including
   * tool time if any.
   */
  totalMs: number;
  /**
   * When the component omitted `endMs` or supplied a value after arrival, use final-segment arrival
   * as the end of speech.
   */
  endFromArrival: boolean;
  /**
   * A tool ran between end of speech and first audio, so the turn is outside the no-tool latency
   * budget in 3.5.
   */
  tool: boolean;
}

/**
 * Pipeline startup timing in milliseconds, using the call opener's `Clock` (credential note, slice
 * 3c-1). The two stages run concurrently and `totalMs` measures through completion of both.
 */
export interface PipelineOpening {
  /** Transcription startup, which also verifies its key. */
  transcriberMs: number;
  /**
   * Preparation of fixed phrases: synthesize cache misses and check the voice key when a phrase
   * comes from cache.
   */
  fixedSpeechMs: number;
  /**
   * Voice key check (`checkKey`). `null` when it did not run, because all phrases were synthesized
   * and synthesis already verified the key.
   */
  keyCheckMs: number | null;
  /** Quantas falas prontas a abertura pediu, e quantas delas vieram do cache. */
  fixedSpeech: number;
  fromCache: number;
  totalMs: number;
}

/** Pipeline components as ledger labels (`<component>:<id>`, such as `transcriber:<id>` in #245). */
export type PipelinePieceKind = "transcriber" | "brain" | "synthesizer";

/**
 * Component cost row (`VoiceSessionEvents.pieceUsage`, section 3.3 of
 * `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`). Missing `costMicrocents` means unmeasured,
 * for example when price or reported usage is missing. It never means zero, as specified in R4 and
 * `SpeechUsage`. `estimated` identifies usage calculated here instead of reported by the provider.
 */
export interface PieceUsageLine {
  piece: PipelinePieceKind;
  id: string;
  model?: string;
  usage: Usage;
  /** Speech synthesis only: characters sent to the provider. */
  characters?: number;
  costMicrocents?: number;
  estimated: boolean;
}

/**
 * Usage row for a model the engine calls separately (`VoiceSessionEvents.sideUsage`), billed at
 * that model's price. `estimated` means the provider reported no usage and the engine estimated
 * from the audio it sent. This estimate can be high but not low.
 */
export interface SideUsageLine {
  model: string;
  pricing: EnginePricing;
  usage: Usage;
  estimated: boolean;
}

export interface VoiceSession {
  on<K extends keyof VoiceSessionEvents>(event: K, handler: VoiceSessionEvents[K]): void;
  /** Caller audio, always 8 kHz mono PCM16. */
  sendAudio(pcm16_8k: Buffer): void;
  sendToolResult(id: string, result: unknown): void;
  /**
   * Asks the engine to speak the given text, such as a recording notice, apology, or waiting
   * message.
   */
  say(text: string): void;
  /**
   * Asks the provider to close the caller's turn and answer what it heard. The silence guard calls
   * this when the provider misses end of turn. Returns `false` if no message was sent because the
   * provider had already closed the turn and was still responding. That response is unforced.
   * Returns `true` or no value if the engine requested closure. Exclude the turn from latency
   * measurements only when the engine acted.
   */
  closeCallerTurn(): boolean | void;
  /**
   * The provider already closed the turn and is preparing a response without sending audio yet. The
   * silence guard checks before asking the caller to repeat. If a response is coming, the prompt
   * would queue behind it and play immediately after, as observed on a real WhatsApp call on
   * 26/11/2026. Wait one additional timeout once, then prompt if audio still has not arrived. If
   * this method is missing, prompt as before.
   */
  answering?(): boolean;
  /**
   * Agent context that does not cause speech on its own. Use the provider's documented mechanism
   * without calling `say`. Without this method, the engine does not accept guidance and the caller
   * records it. After `close`, send nothing.
   */
  guide?(text: string): void;
  /**
   * Milliseconds of speech already played to the caller, accumulated from session start. Playback
   * reports this on interruption before discarding the remainder, so the engine can remove unplayed
   * speech from history. Without this method, the engine keeps the history unchanged.
   */
  played?(ms: number): void;
  /**
   * Caller input as text in `mode: "text"`. Only for engines with `textMode`. The response ends
   * with `turnDone`.
   */
  sendUserText?(text: string): void;
  close(): Promise<void>;
}

export interface EnginePricing {
  /** US cents per conversation minute for providers that bill by time. */
  centsPerMinute?: number;
  /** US cents per million audio tokens. */
  centsPerMillionInputTokens?: number;
  centsPerMillionOutputTokens?: number;
  /** Lower rates for text and cached input. If omitted, use the full rate. */
  centsPerMillionTextInputTokens?: number;
  centsPerMillionCachedInputTokens?: number;
  centsPerMillionTextOutputTokens?: number;
  /** Date the price was checked on the provider's page (YYYY-MM-DD). */
  checkedOn: string;
  source: string;
}

export interface ConnectOptions {
  /** Overrides the engine's default model. */
  model?: string;
  /** Overrides the provider WebSocket URL so tests can point at a fake server. */
  baseUrl?: string;
  /**
   * Timeout to open the connection, then to confirm the session with the provider. Defaults to 10 s
   * for each stage.
   */
  readyTimeoutMs?: number;
  /** Timeout scheduler (`setTimeout` by default). Returns a cancellation function. */
  schedule?: (fn: () => void, delayMs: number) => () => void;
}

/**
 * The provider did not respond before the startup deadline. The caller is already connected and
 * needs an audible response, so `connect` callers treat this as a refusal without further waiting.
 */
export class EngineTimeoutError extends Error {}

/**
 * Key-check result from a closed vocabulary. The panel and health check translate the code and
 * never forward provider text.
 */
export const KEY_CHECK_RESULTS = [
  /** The key was accepted and can access the engine's model. */
  "accepted",
  /** The provider rejected the key because it is invalid, revoked, or lacks permission. */
  "rejected",
  /** The key was accepted but cannot access the engine's model. */
  "model_unavailable",
  /** The provider reported insufficient credit or an account spend cap. */
  "no_credit",
  /** The provider does not serve the country, region, or territory from which this server connects. */
  "region_unavailable",
  /** The provider asked to wait due to rate limiting. */
  "rate_limited",
  /** No response: timeout, DNS failure, connection refused, or dropped connection. */
  "unreachable",
  /** The provider responded with a server error (5xx). */
  "provider_error",
  /** The provider's response differs from the documented response. */
  "unexpected_response",
  /** The engine needs no key. */
  "not_needed",
] as const;
export type KeyCheckResult = (typeof KEY_CHECK_RESULTS)[number];

export interface KeyCheck {
  result: KeyCheckResult;
  /** Model verified, matching the one `connect` opens. Omitted on engines that use no key. */
  model?: string;
}

export interface KeyCheckOptions {
  /** Overrides the engine's default model. */
  model?: string;
  /** Overrides the provider HTTP API URL so tests can point at a fake server. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Response timeout. Defaults to 10 s or 30 s for the full request (`analyze`). */
  timeoutMs?: number;
  /** Timeout scheduler (`setTimeout` by default). Returns a cancellation function. */
  schedule?: (fn: () => void, delayMs: number) => () => void;
}

/**
 * Provider voice. `style` preserves the descriptor from its documentation, such as "Warm" or
 * "Bright".
 */
export interface EngineVoice {
  id: string;
  style?: string;
  /** The provider recommends this voice. The panel localizes the label. */
  recommended?: boolean;
  /**
   * Sample for the Listen button in the agent screen, keyed by spoken language. The path is
   * relative to `apps/panel/public/` (`voice-samples/<engine>/<voice>.<language>.mp3`). If the
   * agent's language has no sample, play pt-BR and label the sample as Portuguese. If neither
   * exists, disable the button and show why. The `voice-samples-exist` check rejects paths with no
   * corresponding file (DESA-397, slice 1a).
   */
  sample?: { "pt-BR"?: string; en?: string; es?: string };
}

/** Source of a provider statement, like `pricing.checkedOn`: address and date checked. */
export interface LocationSource {
  url: string;
  /** `AAAA-MM-DD`. */
  checkedOn: string;
}

/**
 * Where the provider processes audio. The type requires a source for any country claim.
 * `undeclared` means the provider does not publish a location. The panel must say so because
 * leaving it blank could look like a location guarantee.
 */
export type ProcessingLocation =
  | { kind: "this-server" }
  | { kind: "undeclared" }
  | { kind: "country"; country: string; source: LocationSource };

/** Classification input: what was said and what the agent did. */
export interface ClassifyInput {
  /** Call transcript, with one speech turn per line and its speaker. */
  transcript: string;
  /** Names of tools called during the call. */
  tools: readonly string[];
  /**
   * Requests the full format: outcome and analysis in one response. Requires an engine with
   * `analyzes`. Otherwise the request is identical to the outcome-only request.
   */
  analyze?: boolean;
}

export interface ClassifyOptions {
  fetch?: typeof fetch;
  /** Response timeout. Defaults to 10 s or 30 s for the full request (`analyze`). */
  timeoutMs?: number;
  /** Timeout scheduler (`setTimeout` by default). Returns a cancellation function. */
  schedule?: (fn: () => void, delayMs: number) => () => void;
  /** Overrides the provider HTTP API URL so tests can point at a fake server. */
  baseUrl?: string;
  /**
   * Overrides the classification model. If absent, use the engine's default as before. Only
   * classification reads this option. Live voice has its own model.
   */
  model?: string;
}

/**
 * Why classification returned no outcome, using the key-check vocabulary without nonfailure
 * results.
 */
export type ClassifyFailure = Exclude<KeyCheckResult, "accepted" | "not_needed">;

/**
 * Predicted outcome or the reason no result was available. Both variants include provider-reported
 * usage and cost at the text model's rates for the call ledger, since a malformed 200 can still be
 * billed. `costMicrocents` is exact and `costCents` rounds the same value up to whole cents.
 * Classifying a call costs about 0.03 cents, so persist microcents and round once at the total.
 */
export type ClassifyResult = { model: string; usage: Usage; costCents: number; costMicrocents: number } & (
  // `analysis` is included only for the full request, parsed but not yet checked against the
  // transcript.
  | { ok: true; guess: OutcomeGuess; analysis?: AnalysisGuess }
  // `status` is the response's HTTP status. It is `null` when no response arrives, such as a
  // timeout or network failure.
  | { ok: false; failure: ClassifyFailure; status: number | null }
);

/**
 * Transcription for one channel of a recording: text or reason no text was available, always with
 * cost.
 */
export type TranscribeResult = { model: string; usage: Usage; costCents: number } & (
  // Empty `text` means the provider heard no speech and transcription succeeded.
  | { ok: true; text: string }
  | { ok: false; failure: ClassifyFailure; status: number | null }
);

export interface TranscribeInput {
  /** One side of the call, in mono PCM16 WAV. */
  audio: Uint8Array;
  /** Audio duration for per-minute pricing when the provider omits usage. */
  seconds: number;
  /** O idioma do agente (`pt-BR`). */
  language: string;
}

/** Transcribes previously recorded audio after the call. */
export interface RecordingTranscriber {
  /** Transcription model. The prices below apply to this model. */
  model: string;
  pricing: EnginePricing;
  /** O maior WAV mono que o provedor aceita num pedido, em bytes. Acima disto o pedido nem sai. */
  maxAudioBytes: number;
  /** Does not throw. A failure returns `ok: false` with usage billed by the provider. */
  transcribe(apiKey: string, input: TranscribeInput, options?: ClassifyOptions): Promise<TranscribeResult>;
}

/**
 * Fixed question for a decision model (R12, Part 3). Caller speech goes only in `state` as data.
 * `noul` is yes/no and returns probability of yes. `choice` is one supplied option. `score` is a
 * level on a scale.
 */
export type DecisionQuestion =
  | { kind: "noul"; instruction: string; criteria?: { true: string; false: string } }
  | { kind: "choice"; instruction: string; options: Record<string, string> }
  | { kind: "score"; instruction: string; levels: readonly [string, string, ...string[]] };

export type DecisionAnswer =
  | { kind: "noul"; value: number }
  | { kind: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | { kind: "score"; score: number; probabilities: Record<string, number>; confidence: number };

export interface DecideInput {
  state: string;
  questions: Record<string, DecisionQuestion>;
}

/**
 * Decision model result: answers or the reason they are missing, with usage and cost in either
 * case. `late` means the request timed out and was canceled. Cost comes in the same two views as
 * classification (`ClassifyResult`). A request costs thousandths of a cent, so persist microcents
 * in the ledger.
 */
/**
 * `costEstimated` marks an estimate for a sent request without reported usage. Omission or `false`
 * means cost based on usage returned by the provider.
 */
export type DecideResult = { model: string; usage: Usage; costCents: number; costMicrocents: number; costEstimated?: boolean; latencyMs: number } & (
  | { ok: true; answers: Record<string, DecisionAnswer> }
  | { ok: false; failure: ClassifyFailure | "late"; status: number | null }
);

/**
 * Model that makes decisions about text, used by caller speech filtering and later by live
 * analysts. Each model lives in one file under `deciders/`, discovered by `loadDecisionModels`.
 */
export interface DecisionModel {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  pricing: EnginePricing;
  keyless?: boolean;
  /** Does not throw. Sends all questions in one pass. On `timeoutMs`, cancels and returns `late`. */
  decide(apiKey: string, input: DecideInput, options?: ClassifyOptions): Promise<DecideResult>;
  checkKey?(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
}

/** Fragment of the caller's speech as it happens. */
export interface TranscriptPiece {
  /** Text of the segment. A partial can change in the next event. */
  text: string;
  /** True when the service will no longer change this segment. */
  final: boolean;
  /**
   * Alternative transcriptions of this segment, ordered from most to least likely if provided. The
   * reading filter chooses from them (R12, Part 3). Empty when the service supplies none.
   */
  alternatives: readonly string[];
  /** Milliseconds since stream start as reported by the service, omitted if not reported. */
  startMs?: number;
  endMs?: number;
  /**
   * Final events only. The service returned text that was not caller speech, so emit an empty
   * segment. Currently only `echoed_vocabulary`, when the transcript repeats the `prompt`
   * containing the agent's vocabulary. `words` counts discarded words without returning the text.
   * Transcribers without `prompt` do not emit this flag.
   */
  discarded?: TranscriptDiscarded;
}

/** Caller transcript segment discarded by the engine. Includes only reason and size, without text. */
export interface TranscriptDiscarded {
  reason: "echoed_vocabulary";
  words: number;
}

export interface StreamingTranscriptionEvents {
  piece(piece: TranscriptPiece): void;
  /** Incremento de consumo, como em `VoiceSessionEvents.usage`. */
  usage(usage: Usage): void;
  /** A fatal error is followed by `closed`. */
  error(error: Error): void;
  closed(reason: string): void;
}

export interface StreamingTranscription {
  on<K extends keyof StreamingTranscriptionEvents>(event: K, handler: StreamingTranscriptionEvents[K]): void;
  /** Caller audio in 8 kHz mono PCM16, the same signal as the engine input. */
  sendAudio(pcm16_8k: Buffer): void;
  close(): Promise<void>;
}

/**
 * Streaming transcription of the caller next to the voice engine
 * (docs/specs/2026-11-14-transcricao-pura.md). One component per file under `transcribers/`,
 * discovered by `loadTranscribers`. Disabled by default. Calls continue as before unless an agent
 * selects a transcriber.
 */
export interface StreamingTranscriber {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  pricing: EnginePricing;
  /** True when this component needs no key, such as a simulator or local implementation. */
  keyless?: boolean;
  /**
   * Organization key used by this component if it shares another component's stored key. OpenAI
   * transcription shares the OpenAI Realtime engine key (`engine.openai-realtime.api_key`) without
   * adding another. Otherwise use `transcriber.<id>.api_key`.
   */
  keySetting?: string;
  /** Maximum vocabulary terms the service accepts. For a longer list, use the first N. */
  maxVocabulary: number;
  connect(config: { language: string; vocabulary: readonly string[] }, apiKey: string, options?: ConnectOptions): Promise<StreamingTranscription>;
  checkKey?(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
}

/**
 * Transcriber startup was refused with a reason from the key-check vocabulary. The `connect` caller
 * records the reason on the timeline and keeps provider text in the logs only.
 */
export class TranscriberOpenError extends Error {
  constructor(
    readonly result: Exclude<KeyCheckResult, "accepted" | "not_needed">,
    message: string,
  ) {
    super(message);
  }
}

export interface VoiceEngine {
  id: string;
  label: string;
  /** Audio processor: `google`, `openai`, or `none` for the simulated engine, which runs locally. */
  provider: string;
  processingLocation: ProcessingLocation;
  /** Voices offered by the panel. */
  voices?: readonly EngineVoice[];
  /** Voice used when the agent has no selection. */
  defaultVoice?: string;
  /** True when the engine does not require a key, as with the simulated engine. */
  keyless?: boolean;
  /**
   * True for the pipeline engine (R5), which assembles components from `agents.pipeline`. It is
   * never the agent's `engine`. The session reads that column and provides each component and key
   * in `PipelineConnectOptions`. The panel lists the pipeline but disables it until the directory
   * contains real transcription (slice 5b-1). Neither the panel nor its routes write it as the
   * agent engine.
   */
  assembled?: boolean;
  pricing: EnginePricing;
  /**
   * Source of this engine's caller end-of-turn event (`callerTurnEnded`), fixed per engine. If the
   * silence guard ends a turn with no event, the session records `guardTurns` for this engine and
   * `source`. When the engine omits the declaration, guard-closed turns without this event are not
   * counted.
   */
  callerTurnSource?: CallerTurnSource;
  /**
   * Engine supports text-mode agent tests (`mode: "text"`, `sendUserText`, and `turnDone`). Engines
   * without this declaration cannot run them.
   */
  textMode?: true;
  connect(config: VoiceSessionConfig, apiKey: string, options?: ConnectOptions): Promise<VoiceSession>;
  /**
   * Reads conversation text and returns a commercial outcome with confidence and supporting speech.
   * Engines that do not classify leave the method out, and the routine records no classification.
   * Does not throw. An unreachable provider, unexpected reply, or exhausted credit returns
   * `ok: false` with the reason, which the routine records in the call timeline.
   */
  classifyOutcome?(apiKey: string, input: ClassifyInput, options?: ClassifyOptions): Promise<ClassifyResult>;
  /**
   * True when `classifyOutcome` accepts a custom classification target through `baseUrl` and
   * `model` in `ClassifyOptions`. Only these engines get endpoint and model fields in the panel.
   * Other engines classify at their official address.
   */
  classifyTarget?: boolean;
  /**
   * Known price per million tokens for classification models used by this engine. A model can be
   * saved without a custom endpoint only when it has a price here, because the engine's own
   * provider bills it and usage needs a rate to become a cost. The panel rejects an unlisted model
   * on save. At request time, a manually saved unlisted model falls back to the listed model with a
   * measured rate. A custom endpoint's provider bills its own models, so this table is not required
   * for them.
   */
  classifyPricing?(model: string): EnginePricing | undefined;
  /**
   * True when `classifyOutcome` supports `analyze` and returns call analysis. An engine without
   * this declaration skips analysis, and the routine logs the reason on the timeline.
   */
  analyzes?: boolean;

  /**
   * Transcribes a recording for a call without a transcript, one side at a time. Optional like
   * `classifyOutcome`. The panel explains when the engine has no transcription method.
   */
  transcription?: RecordingTranscriber;

  /**
   * Verifies the key without opening a voice session or incurring cost. Uses the least expensive
   * call that proves the key works for the model `connect` opens. Does not throw or log the key.
   */
  checkKey(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
}

/**
 * Uma voz que o sintetizador oferece, lida da conta do operador (R5, voz do pipeline).
 */
export interface SynthesizerVoice {
  id: string;
  name: string;
  /**
   * Languages the provider marks verified for the voice (`pt-BR`, and others). Empty if the
   * provider lists none.
   */
  languages: readonly string[];
  /** Provider-hosted sample. Playback does not spend credits. */
  previewUrl?: string;
}

export type SynthesizerVoicesResult = { ok: true; voices: SynthesizerVoice[] } | { ok: false; failure: BrainFailure; status: number | null };

/** Model price per character, as charged by ElevenLabs, with the source and date checked. */
export interface SynthesizerPricing {
  centsPerThousandCharacters: number;
  source: string;
  /** `AAAA-MM-DD`. */
  checkedOn: string;
}

/**
 * Speech usage increments, as in `VoiceSessionEvents.usage`. Cost tracking sums the events. Emitted
 * when text is sent to the provider because sending is billable, even if an interruption discards
 * its audio. Missing `costMicrocents` means unknown price because the table lacks the model. It
 * never means zero. `estimated` remains true until the count is checked against account usage.
 */
export interface SpeechUsage {
  characters: number;
  costMicrocents?: number;
  estimated: true;
}

export interface SpeechEvents {
  /** PCM16 mono 8 kHz, como `VoiceSessionEvents.audio`. */
  audio(pcm16_8k: Buffer): void;
  /** Cumulative characters converted to audio. Used to cut agent speech on interruption (slice 4). */
  spoken(chars: number): void;
  /** Provider usage increment for sent content, with cost. */
  usage(usage: SpeechUsage): void;
  /** Generation of this speech has finished. Does not follow `cancel`. */
  done(): void;
  error(error: Error): void;
}

export interface Speech {
  on<K extends keyof SpeechEvents>(event: K, handler: SpeechEvents[K]): void;
  /** Text chunks from the brain. `flush` forces generation from the text already received. */
  push(text: string, options?: { flush?: boolean }): void;
  /** No more text will arrive. The provider generates the rest and ends with `done`. */
  end(): void;
  /** Cancels generation and discards undelivered audio. The provider charges for text already sent. */
  cancel(): void;
}

/** Startup failure reason from the key-check vocabulary. */
export type SynthesizerOpenFailure = Exclude<KeyCheckResult, "accepted" | "not_needed">;

/**
 * Speech did not open. The caller treats this as startup refusal. Provider text only goes in
 * `message` for the log.
 */
export class SynthesizerOpenError extends Error {
  readonly reason: SynthesizerOpenFailure;
  constructor(reason: SynthesizerOpenFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface SpeakConfig {
  voiceId: string;
  /** BCP 47, ex.: "pt-BR". */
  language: string;
  /** Overrides the synthesizer's default model. */
  model?: string;
}

/**
 * Pipeline voice (R5). Takes streamed text and returns 8 kHz mono PCM16. Each provider has one file
 * under `synthesizers/`, discovered by `loadSynthesizers`.
 */
export interface SpeechSynthesizer {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  /** Default model when the caller provides no override. */
  defaultModel: string;
  /** Price of the default model. */
  pricing: SynthesizerPricing;
  /** Model price. `undefined` means unknown price. */
  pricingOf(model: string): SynthesizerPricing | undefined;
  keyless?: boolean;
  /** Link to obtain the key, as shown in the panel. */
  keyUrl?: string;
  /** Does not throw. */
  listVoices(apiKey: string, options?: KeyCheckOptions): Promise<SynthesizerVoicesResult>;
  /** Does not throw, synthesize speech, or log the key. */
  checkKey(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
  /** Opens a speech stream. Throws `SynthesizerOpenError` with a reason from the closed vocabulary. */
  speak(config: SpeakConfig, apiKey: string, options?: ConnectOptions): Promise<Speech>;
}

/**
 * Only the pipeline engine reads these `connect` options (section 3.3 of
 * `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`). The caller chooses all three components and
 * decrypts their individual keys. This extends `ConnectOptions` for the pipeline only.
 */
export interface PipelinePieces {
  transcriber: { piece: StreamingTranscriber; apiKey: string };
  /**
   * Requires a brain with `chat`. Missing `price` means an unknown rate and the ledger row has no
   * cost, rather than zero.
   */
  brain: { piece: Brain; apiKey: string; model: string; price?: BrainPrice };
  synthesizer: { piece: SpeechSynthesizer; apiKey: string; voiceId: string; model?: string };
}

export interface PipelineConnectOptions extends ConnectOptions {
  pieces: PipelinePieces;
  /** Organization for the call. The fixed speech cache does not cross organizations. */
  organizationId: string;
  /**
   * Fixed speech that the caller needs available without further charges, such as cost-limit
   * farewells. Synthesize at `connect` with the engine's failure message and play it through
   * `say(text)` with exactly the same text.
   */
  fixedSpeech?: readonly string[];
  /**
   * The call opener will transfer the call on component failure when the agent has
   * `transfer_to_e164` (slice 3c-2). When `true`, prepare `PIPELINE_TRANSFER_SPEECH` at `connect`
   * instead of failure speech and play it on failure. If omitted, use the normal path.
   */
  transferOnFailure?: boolean;
  /**
   * Call cost cap, checked before each brain request (pipeline design, section 3.3).
   * `remainingMicrocents` is the current budget in microcents or `undefined` when unlimited. If the
   * estimated worst case (estimated input + `maxTokens` × price) exceeds the remainder, skip the
   * request and call `reached(worstCaseMicrocents)`. The caller plays the cost-limit farewell
   * through `say` with audio already prepared in `fixedSpeech`. With a cap and no known model
   * price, skip the request and call `reached` with `undefined`. If the cap option is omitted, the
   * engine does not check.
   */
  ceiling?: {
    remainingMicrocents(): number | undefined;
    reached(worstCaseMicrocents: number | undefined): void;
  };
  /**
   * Session clock (convention 10) for turn latency and startup timing (slice 3c-1). Without it, the
   * engine produces no measurement.
   */
  clock?: Clock;
}

/**
 * Pipeline component failure (section 3.4). `reason` comes from the key-check vocabulary. Keep
 * provider text in `message` for logging only. `fatal` indicates whether the session emits `closed`
 * afterward. A single brain failure lets the conversation continue.
 */
export class PipelinePieceError extends Error {
  constructor(
    readonly piece: PipelinePieceKind,
    readonly pieceId: string,
    readonly reason: Exclude<KeyCheckResult, "accepted" | "not_needed">,
    readonly fatal: boolean,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Pipeline startup failed because a component refused (section 3.4). `reason` is from the closed
 * vocabulary and provider text stays in `message` for the log. `spent` is usage already incurred
 * before refusal, for example synthesized fixed speech. The caller records it in the attempt ledger
 * so the cost is accounted for.
 */
export class PipelineOpenError extends Error {
  constructor(
    readonly piece: PipelinePieceKind,
    readonly pieceId: string,
    readonly reason: Exclude<KeyCheckResult, "accepted" | "not_needed">,
    readonly spent: readonly PieceUsageLine[],
    message: string,
  ) {
    super(message);
  }
}

// Defined here because the panel imports values only via `@deskvoice/voice-engine/types`. The
// barrel imports load.ts, whose `new URL("./engines", import.meta.url)` Turbopack does not resolve.
/**
 * Per-organization outcome classification (`calls.outcome_enabled` in `settings`). Defaults to
 * disabled. Each classified call sends the transcript as text in a paid request, so upgrading does
 * not start spend or data transfer without an operator decision. Only `true` enables it.
 */
export const OUTCOME_SETTING = "calls.outcome_enabled";
export const outcomeEnabledOf = (stored: unknown): boolean => stored === true;

/**
 * Per-organization post-call analysis (`calls.analysis_enabled` in `settings`). Defaults to
 * disabled for the same reason as classification. When enabled, send the full provider request and
 * save the outcome with the analysis. Only `true` enables it.
 */
export const ANALYSIS_SETTING = "calls.analysis_enabled";
export const analysisEnabledOf = (stored: unknown): boolean => stored === true;

/**
 * Per-organization transcription of recorded calls without text (`calls.transcription_enabled`).
 * Defaults to disabled because each transcription sends recorded audio to the engine provider and
 * incurs a charge. Only `true` enables it.
 */
export const TRANSCRIPTION_SETTING = "calls.transcription_enabled";
export const transcriptionEnabledOf = (stored: unknown): boolean => stored === true;

/**
 * Automatically transcribes recordings at call end when the call produced no speech text
 * (`calls.auto_transcription_enabled`). Defaults to disabled because it makes a paid request for
 * every call without text without a person requesting it. Requires `calls.transcription_enabled` as
 * permission to send audio to the provider. Only `true` enables it.
 */
export const AUTO_TRANSCRIPTION_SETTING = "calls.auto_transcription_enabled";
export const autoTranscriptionEnabledOf = (stored: unknown): boolean => stored === true;

/**
 * Per-organization live caller speech decision model (`calls.decision_model` in `settings`, using a
 * model ID). Defaults to disabled. Each speech segment becomes a paid request sending caller text
 * to the provider. Only a text ID enables it, and the caller checks that the model exists in this
 * installation.
 */
export const DECISION_MODEL_SETTING = "calls.decision_model";
export const decisionModelOf = (stored: unknown): string | undefined => (typeof stored === "string" && stored.trim() !== "" ? stored.trim() : undefined);
/**
 * Decision model key, encrypted like engine keys. The operator supplies it independently of the
 * voice engine key.
 */
export const decisionModelKeySetting = (modelId: string): string => `decision_model.${modelId}.api_key`;

/**
 * Endpoint, model, and key for classification, in one setting per engine
 * (`engine.<id>.classify_target` in `settings`). OpenAI-compatible providers such as DeepSeek,
 * Qwen, OpenRouter, and Groq can classify with one short JSON-output request per call. This
 * supports operators without an OpenAI or Google key. Real-time voice continues to use official
 * endpoints because compatible providers do not offer two-way audio. Without overrides, the OpenAI
 * engine uses `https://api.openai.com/v1`, `gpt-5-nano`, and its own key. A custom endpoint takes
 * its own encrypted `apiKey`, supplied for that address. Never send the engine key to a custom
 * endpoint. Changing the endpoint requires entering a key again. A model override without an
 * endpoint still uses OpenAI with the engine key. It requires a price in `classifyPricing`. The
 * panel refuses unpriced models, and the engine falls back to the priced default if a previously
 * saved model is no longer listed.
 */
export const engineClassifyTargetSetting = (engineId: string): string => `engine.${engineId}.classify_target`;

/** Operator's classification target. Empty means the engine default. */
export interface ClassifyTarget {
  baseUrl?: string;
  model?: string;
}

/**
 * Stored configuration allows only text fields and does not validate their contents here. `apiKey`
 * is encrypted.
 */
export interface StoredClassifyTarget {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

// Treat empty or non-text fields as missing.
const storedText = z.string().min(1).optional().catch(undefined);
const storedClassifyTarget = z.object({ baseUrl: storedText, model: storedText, apiKey: storedText }).catch({});

export const storedClassifyTargetOf = (stored: unknown): StoredClassifyTarget => storedClassifyTarget.parse(stored);

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/**
 * Whether the address is valid for classification. Require `https` to protect the provider key in
 * the header, since `http` would send it in plaintext. Reject credentials in the URL. A literal
 * host IP must be public under the connectors' network guard rules. The network guard checks
 * hostnames again after DNS resolution when sending the request.
 */
export const isClassifyBaseUrl = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" || host === "" || url.username !== "" || url.password !== "") return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  return isIP(host) === 0 || isPublicAddress(host);
};

/** Stored address without the trailing slash, so a path can be appended. `undefined` if invalid. */
export const classifyBaseUrlOf = (stored: unknown): string | undefined => {
  if (typeof stored !== "string") return undefined;
  const value = stored.trim().replace(/\/+$/, "");
  return isClassifyBaseUrl(value) ? value : undefined;
};

/** O nome do modelo: o que o provedor publica (`deepseek-chat`, `qwen/qwen3-32b`), ou `undefined`. */
export const classifyModelOf = (stored: unknown): string | undefined => {
  if (typeof stored !== "string") return undefined;
  const value = stored.trim();
  return MODEL_NAME.test(value) ? value : undefined;
};

/** Why classification did not send a request to the configured endpoint. */
export type ClassifyDestinationRefusal =
  /**
   * Stored endpoint is not public `https`, for example after an out-of-panel edit, or the network
   * guard refused it when sending.
   */
  | "endpoint_refused"
  /**
   * The endpoint has no key of its own. The engine key was issued for a different address and
   * cannot be used.
   */
  | "endpoint_key_missing";

/**
 * Classification target as resolved from the stored settings. Without an endpoint, use the engine
 * default, a valid model override if present, and the engine key. Use a configured endpoint only
 * when the address is valid and its own key is present. `endpointKey` remains encrypted. Otherwise
 * return the reason no request can be sent. An invalid model falls back to the engine default.
 */
export const classifyDestinationOf = (
  stored: unknown,
): { ok: true; target: ClassifyTarget; endpointKey?: string } | { ok: false; reason: ClassifyDestinationRefusal } => {
  const { baseUrl: storedBaseUrl, model: storedModel, apiKey } = storedClassifyTargetOf(stored);
  const model = classifyModelOf(storedModel);
  const withModel = model !== undefined ? { model } : {};
  if (storedBaseUrl === undefined) return { ok: true, target: withModel };
  const baseUrl = classifyBaseUrlOf(storedBaseUrl);
  if (baseUrl === undefined) return { ok: false, reason: "endpoint_refused" };
  if (apiKey === undefined) return { ok: false, reason: "endpoint_key_missing" };
  return { ok: true, target: { baseUrl, ...withModel }, endpointKey: apiKey };
};

/** Pipeline session includes startup timing when supplied with `clock`. */
export interface PipelineVoiceSession extends VoiceSession {
  readonly opening?: PipelineOpening;
}

/**
 * Engine that assembles components from `agents.pipeline` (`engines/pipeline.ts`, `assembled`). The
 * contract lives here so the call opener can find it through `loadEngines()` without importing the
 * engine file.
 */
export interface PipelineEngine extends VoiceEngine {
  readonly assembled: true;
  /** Refuses startup without `options.pieces` because the pipeline has no default components. */
  connect(config: VoiceSessionConfig, apiKey: string, options?: PipelineConnectOptions): Promise<PipelineVoiceSession>;
}

/** Engine discovered by directory that assembles components from `agents.pipeline`. */
export const isPipelineEngine = (engine: VoiceEngine | undefined): engine is PipelineEngine => engine?.assembled === true;
