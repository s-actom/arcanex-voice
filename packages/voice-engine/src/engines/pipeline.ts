import { spokenLanguageOf, type Clock, type SpokenLanguage } from "@deskvoice/core";
import type { BrainChat, BrainChatMessage, BrainFailure, BrainToolCall } from "../brain";
import { isAgreementOnly } from "../agreement";
import { SessionEmitter } from "../emitter";
import { estimateCostMicrocents } from "../pricing";
import { prepareFixedSpeech, type FixedSpeechCache } from "../synthesis";
import {
  PipelineOpenError,
  PipelinePieceError,
  SynthesizerOpenError,
  TranscriberOpenError,
  type KeyCheckResult,
  type PipelineConnectOptions,
  type PipelineOpening,
  type PipelinePieceKind,
  type PipelineEngine,
  type PipelinePieces,
  type PieceUsageLine,
  type PipelineVoiceSession,
  type Speech,
  type StreamingTranscription,
  type TranscriptPiece,
  type Usage,
  type VoiceSessionConfig,
  type VoiceSessionEvents,
} from "../types";

/**
 * Pipeline voice engine (R5, slice 3a). Transcription, brain, and speech synthesis run in series as
 * independently selected components. See `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`, 3.3 and 3.4.
 *
 * `PipelineConnectOptions.pieces` injects the components. This file knows only their contracts from
 * `types.ts` and `brain.ts`. `fences/engines-do-not-import-pieces.test.ts` prevents concrete imports
 * from `transcribers/`, `synthesizers/`, or `brains/` in `engines/`.
 *
 * Since slice 5b-1, `engines/` discovers this `default` engine marked `assembled`. `loadEngines()`
 * and the panel list it, but it is never set as an agent's `engine`. The session opens it from
 * `agents.pipeline`, and the panel disables it while there is no real transcriber in the directory.
 *
 * Turn cycle (3.3):
 * 1. Send caller audio to transcription. New text emits `callerActivity({ words: true })`.
 * 2. A `final` segment ends the turn. Otherwise `closeCallerTurn` uses the latest partial.
 * 3. Send final speech to the brain (`chat`) with instructions, history, and tools.
 * 4. Stream text to the synthesizer (`push`) and send `flush` at sentence boundaries.
 * 5. On `toolCall`, `sendToolResult` delivers the result and the brain is called again.
 * 6. `say(text)` sends text directly to the synthesizer.
 * 7. `guide(text)` becomes a `system` message in the next brain request.
 *
 * ElevenLabs' `inactivity_timeout` is 20 s. The design starts speech only when the brain sends
 * its first text and closes it with `end` when the brain finishes. The stream never idles while
 * waiting on a tool or the caller. `BRAIN_TIMEOUT_MS` defaults to 15 s, so a stuck brain times out
 * before the voice deadline. Opening speech after the first text on each response adds to
 * `voiceFirstAudioMs`, but that cost was not measured.
 *
 * `prepareFixedSpeech` synthesizes fixed phrases at `connect`: the failure phrase from 3.4 and any
 * `fixedSpeech` supplied by the opener, including cost-limit farewells. A process-local cache stays
 * scoped to the organization. `say(text)` with exactly the same text plays the existing audio.
 *
 * On failure (3.4), never leave the active call silent. A synthesizer or transcriber that closes
 * mid-call triggers the prepared failure phrase, fatal `error` (`PipelinePieceError`), and `closed`.
 * On one brain failure, ask the caller to repeat and emit a nonfatal `error`. Two consecutive
 * failures are fatal. The reason is from a closed vocabulary and provider text stays in the log message.
 * A transcriber `error` alone is nonfatal under `StreamingTranscriptionEvents`. The conversation
 * continues. Only `closed` ends the session, using the last error's reason when it was a
 * `TranscriberOpenError`.
 *
 * Before each brain request (3.3, slice 3b-2), if `ceiling` is supplied, use the model rate to price
 * estimated input (one token per byte of sent `messages` and `tools`) and `PIPELINE_BRAIN_MAX_TOKENS`
 * output. If this exceeds the remaining budget, skip the request and call `ceiling.reached` so the
 * opener can play the prepared farewell. With a cap and no known price, skip the request because the
 * worst case cannot be priced. Startup normally refuses unpriced parts, so this is a fallback.
 *
 * For turn latency (3.5, slice 3c-1), with `clock` (convention 10), emit `pipelineTurnLatency` once
 * when the response's first audio reaches the session opener. Add the final segment's `endMs` to
 * the first audio time sent to transcription. If `endMs` is absent, use arrival with `endFromArrival`.
 * Mark `tool: true` when the first audio comes from text returned after a tool call (slice 3c-2).
 * Then `totalMs` includes the tool and `brainFirstTextMs` uses the request that resumed after it.
 * When the brain spoke before the tool call and supplied the first audio from that earlier speech,
 * use `tool: false` regardless of whether the round ended before audio delivery. A turn that did
 * not play a response, such as a failure, cap, ended call, or empty response, emits nothing. Requests
 * to repeat and fixed speech do not count as responses. No `clock` means no measurement.
 *
 * Startup timing (credential note, slice 3c-1) is returned in `opening` with `clock`. It includes
 * transcription opening, which proves that key, and fixed phrase preparation. When any phrase comes
 * from cache it also includes the voice's `checkKey`. Without a cache hit, synthesis verified the
 * voice key and the check does not run. The first brain request verifies the brain key.
 *
 * On interruption (slice 4), new caller text while the brain's response is at the front of the
 * queue emits `interrupted`, cancels the voice and brain request, and keeps only `spoken` text
 * for delivered audio in the transcript and history. The next request receives what the caller
 * heard. Only text can interrupt, including in `noisy` mode, because the transcriber does not signal
 * speech start. An interruption leaves `say` and fixed speech intact. Agent transcript text arrives
 * after delivery or after truncation.
 *
 * Acknowledgment (slice 6, R-lista rule, `agreement.ts`): while the response is playing, an utterance
 * made entirely of acknowledgments in the agent's language ("aham", "sim", "tá") leaves it playing.
 * The first unlisted word interrupts. Its `final` or guard-closed partial enters transcript and history
 * without starting a brain request. Outside an active response, "sim" is an answer and starts a turn.
 *
 * `PipelineOpenError` reports the refused component, reason, and usage already incurred when fixed
 * phrases were synthesized before another component refused, so the attempt ledger records the cost.
 */

/*
 * Speak all three engine messages in the agent's language (`config.language` via
 * `spokenLanguageOf`, as with `HANDOFF_GREETINGS`). The speech synthesizer receives the text
 * directly, without a brain to translate it (DESA-517).
 */
/** Failure message from section 3.4, using the `FAREWELL` pattern. */
export const PIPELINE_FAILURE_SPEECH: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Estou com um problema técnico e não vou conseguir continuar. Se puder, ligue de novo em alguns minutos. Obrigado.",
  en: "I'm having a technical problem and won't be able to continue. If you can, please call again in a few minutes. Thank you.",
  es: "Tengo un problema técnico y no voy a poder continuar. Si puede, vuelva a llamar en unos minutos. Gracias.",
};
/**
 * Transfer message from section 3.4 (slice 3c-2). Plays in place of the failure message when the
 * session owner will transfer after failure (`transferOnFailure`, the agent with
 * `transfer_to_e164`).
 */
export const PIPELINE_TRANSFER_SPEECH: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Estou com um problema técnico e não vou conseguir continuar. Vou transferir você para uma pessoa da equipe. Um instante, por favor.",
  en: "I'm having a technical problem and won't be able to continue. I'm going to transfer you to someone on the team. One moment, please.",
  es: "Tengo un problema técnico y no voy a poder continuar. Voy a transferirlo con una persona del equipo. Un momento, por favor.",
};
/** Message the caller hears when a brain request fails and the conversation continues (section 3.4). */
export const PIPELINE_BRAIN_RETRY_SPEECH: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Desculpe, não consegui responder agora. Pode repetir, por favor?",
  en: "Sorry, I couldn't answer just now. Could you repeat that, please?",
  es: "Disculpe, no pude responder ahora. ¿Puede repetir, por favor?",
};
/** Timeout for a brain request. Intentionally below the 20 s ElevenLabs `inactivity_timeout`. */
export const BRAIN_TIMEOUT_MS = 15_000;
/**
 * Output cap for each brain request (`BrainChatRequest.maxTokens`, DESA-420 decision (a)). Fits a
 * spoken reply and keeps the worst-case cost small enough to avoid needless refusals near the cap.
 * Whether it truncates any real response has not been measured.
 */
export const PIPELINE_BRAIN_MAX_TOKENS = 4096;
/** Time for transcription to close and report final usage when another component ended the session. */
export const TRANSCRIBER_CLOSE_MS = 2_000;
/** Consecutive brain failures that end the call (section 3.4). */
const BRAIN_FAILURES_TO_GIVE_UP = 2;

/**
 * Sentence boundary. Sends `flush` so the synthesizer generates queued text without waiting for
 * more.
 */
const SENTENCE_END = /[.!?…:;]["'”»)\]]*\s*$/;

type Failure = Exclude<KeyCheckResult, "accepted" | "not_needed">;
type Defer = (task: () => void) => void;

export interface PipelineEngineOptions {
  /** Cache for fixed speech. Defaults to the process cache from `prepareFixedSpeech`. */
  fixedSpeechCache?: FixedSpeechCache;
  /**
   * Schedules events emitted just after `connect`, giving the caller time to register handlers.
   * Defaults to `setImmediate`.
   */
  defer?: Defer;
  /** Brain `fetch`. Tests point it at a fake server. */
  fetch?: typeof fetch;
  /** Brain request timeout. Defaults to `BRAIN_TIMEOUT_MS`. */
  brainTimeoutMs?: number;
}

/** Text passed to the brain as a tool result. */
const toolContent = (result: unknown): string => (typeof result === "string" ? result : (JSON.stringify(result) ?? "null"));

/**
 * Brain `args` arrive as text. The tool executor validates with zod. Non-JSON text passes through
 * as received.
 */
const toolArgs = (args: string): unknown => {
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
};

const failureOf = (error: unknown): Failure => {
  if (error instanceof SynthesizerOpenError) return error.reason;
  if (error instanceof TranscriberOpenError) return error.result;
  return "unreachable";
};

/**
 * Estimate one token per UTF-8 byte for requests without reported usage, following Jev and
 * `brain-http.ts`.
 */
const bytesOf = (value: unknown): number => Buffer.byteLength(typeof value === "string" ? value : (JSON.stringify(value) ?? ""), "utf8");

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Brain response for speech synthesis: the turn's text, its history message when the round has
 * finished, and whether it already appears in the transcript. Interruptions truncate this response
 * (slice 4).
 */
interface Reply {
  text: string;
  message?: BrainChatMessage;
  settled: boolean;
}

/**
 * Speech in the output queue: live speech with an open synthesizer stream or pre-rendered fixed
 * speech.
 */
interface Utterance {
  /** Audio that arrived before this speech reached the front of the queue. */
  held: Buffer[];
  /** Response for a turn. Delivering its first audio completes the latency measurement. */
  turn?: Turn;
  /**
   * Brain response this turn speaks. Interruptions affect this response only and leave `say` and
   * fixed speech intact.
   */
  reply?: Reply;
  /** Characters (code points) with audio already delivered to the consumer, tracked in `spoken`. */
  heard: number;
  /** `spoken` characters for audio still queued. They become `heard` once the audio is delivered. */
  heldSpoken?: number;
  finished: boolean;
  readonly cancelled: boolean;
  push(text: string, flush: boolean): void;
  end(): void;
  cancel(): void;
}

/** Fixed speech has ready-to-play audio and sends nothing to the synthesizer. */
const readyUtterance = (audio: Buffer): Utterance => ({
  held: [audio],
  heard: 0,
  finished: true,
  cancelled: false,
  push: () => undefined,
  end: () => undefined,
  cancel: () => undefined,
});

/**
 * What `final` adds after its `said` prefix, starting at a word boundary. If the partial ends in a
 * cut-off word, for example "Quero falar co" versus "Quero falar com a Ana.", start the remainder
 * at the beginning of that word ("com a Ana.") so the brain does not receive a fragment. A word
 * includes letters (`\p{L}`), combining marks (`\p{M}`), and digits. Treat hyphens and apostrophes
 * inside words as part of them ("guarda-chuva", "d'água"). Spaces and punctuation already separate
 * words at a boundary. Drop punctuation that closes the preceding phrase, such as a comma, period,
 * or dash. Keep opening punctuation such as opening quotes, "¿", or "¡". If the final only
 * completes the cut-off word, with or without punctuation ("Quero marca" and "Quero marcar."),
 * there is no remainder and no new turn.
 */
export const restAfterPartial = (said: string, text: string): string => {
  const after = text.slice(said.length);
  const cut = WORD_END.test(said) && WORD_START.test(after);
  const from = cut ? said.length - (WORD_TAIL.exec(said)?.[0].replace(LEADING_JOINERS, "").length ?? 0) : said.length;
  const rest = text.slice(from);
  // A final transcript that merely completes the cut-off word ("Quero marca" and "Quero marcar.")
  // adds no new speech. The brain already answered the partial and does not start a turn for that
  // word alone.
  if (cut && ONLY_PUNCTUATION.test(rest.slice(WORD_HEAD.exec(rest)?.[0].length ?? 0))) return "";
  return rest.replace(BOUNDARY_PUNCTUATION, "").trim();
};
/**
 * Word ending in `said`: a letter, mark, or digit, or a hyphen or apostrophe immediately after one
 * of those.
 */
const WORD_END = /[\p{L}\p{M}\p{N}]['’-]?$/u;
/**
 * Word continuing in the remainder: a letter, mark, or digit, or a hyphen or apostrophe immediately
 * before one of those.
 */
const WORD_START = /^['’-]?[\p{L}\p{M}\p{N}]/u;
const WORD_TAIL = /[\p{L}\p{M}\p{N}'’-]+$/u;
const LEADING_JOINERS = /^['’-]+/u;
/** Word at the start of the remainder, including a hyphen or apostrophe between letters. */
const WORD_HEAD = /^[\p{L}\p{M}\p{N}'’-]+/u;
/** Only whitespace and punctuation. */
const ONLY_PUNCTUATION = /^[\s\p{P}]*$/u;
const BOUNDARY_PUNCTUATION = /^[\s,;:.!?…\-–—]+/u;

/** First `chars` code points of `text`, using the synthesizer's `countCharacters` convention. */
const firstCharacters = (text: string, chars: number): string => [...text].slice(0, Math.max(0, chars)).join("");

/** Live speech. Text arriving before the synthesizer opens waits and is sent in order once it opens. */
class LiveUtterance implements Utterance {
  held: Buffer[] = [];
  turn?: Turn;
  reply?: Reply;
  heard = 0;
  heldSpoken?: number;
  finished = false;
  private speech: Speech | undefined;
  private readonly queued: Array<{ text: string; flush: boolean }> = [];
  private ended = false;
  private wasCancelled = false;

  get cancelled(): boolean {
    return this.wasCancelled;
  }

  /**
   * Once the synthesizer opens, send queued text. If `cancel` has already run, cancel the
   * late-opening speech.
   */
  opened(speech: Speech): void {
    if (this.wasCancelled) return speech.cancel();
    this.speech = speech;
    for (const { text, flush } of this.queued.splice(0)) speech.push(text, { flush });
    if (this.ended) speech.end();
  }

  push(text: string, flush: boolean): void {
    if (this.speech) this.speech.push(text, { flush });
    else this.queued.push({ text, flush });
  }

  end(): void {
    this.ended = true;
    this.speech?.end();
  }

  /** Text queued before the synthesizer opened never reaches the provider and incurs no charge. */
  cancel(): void {
    this.wasCancelled = true;
    this.queued.length = 0;
    this.speech?.cancel();
  }
}

/**
 * Caller turn timestamps in `clock` milliseconds (3.5). `askedAt` is the current brain request.
 * `firstTextAt`, `textAskedAt`, and `firstPushAt` are from the response whose audio played.
 */
interface Turn {
  endAt: number;
  arrivedAt: number;
  endFromArrival: boolean;
  tool: boolean;
  askedAt?: number;
  textAskedAt?: number;
  firstTextAt?: number;
  firstPushAt?: number;
  emitted: boolean;
}

class PipelineSession implements PipelineVoiceSession {
  private readonly emitter = new SessionEmitter();
  private readonly history: BrainChatMessage[] = [];
  /**
   * History additions after the current round ends, kept out of the middle of tool calls and
   * results.
   */
  private readonly waiting: BrainChatMessage[] = [];
  private readonly guidance: string[] = [];
  private readonly output: Utterance[] = [];
  private chat: BrainChat | undefined;
  /** Brain round in progress: a request or its pending tools. */
  private busy = false;
  private pendingTools: { calls: BrainToolCall[]; results: Map<string, string> } | undefined;
  private brainFailures = 0;
  private lastPartial: string | undefined;
  /** Partial already used by `closeCallerTurn`. Its late `final` does not start another turn. */
  private forcedPartial: string | undefined;
  private lastHeard = "";
  /**
   * The current segment started as an acknowledgment while a response was playing (slice 6). Its
   * `final` is also an acknowledgment.
   */
  private agreementSegment = false;
  /**
   * Acknowledgments in model history. An acknowledgment queued during a round does not start a new
   * brain request by itself after that round ends.
   */
  private readonly agreements = new WeakSet<BrainChatMessage>();
  /** Last transcription `error`, explaining any `closed` event that follows it. */
  private transcriptionError: unknown;
  private finished = false;
  /** Start of the transcription stream on `clock`: when its first audio was sent. */
  private streamStartedAt: number | undefined;
  /** `endMs` of the latest partial, used when `closeCallerTurn` forces the turn closed. */
  private lastPartialEndMs: number | undefined;
  /** Latest speech end that has not been sent to the brain, plus the current round's turn. */
  private pendingTurn: Turn | undefined;
  private roundTurn: Turn | undefined;
  /**
   * The caller interrupted while a tool was running. Wait for the new speech before continuing
   * after the tool (slice 4).
   */
  private toolsInterrupted = false;
  /** Usage synthesized during setup that has not reached the ledger. */
  private openingUsage: { characters: number; costMicrocents?: number } | undefined;

  constructor(
    private readonly config: VoiceSessionConfig,
    private readonly pieces: PipelinePieces,
    private readonly transcription: StreamingTranscription,
    private readonly fixedAudio: Map<string, Buffer>,
    /**
     * What plays when a component fails: failure speech or the transfer message
     * (`transferOnFailure`).
     */
    private readonly failureSpeech: string,
    fixedUsage: { characters: number; costMicrocents?: number },
    private readonly options: { fetch?: typeof fetch; brainTimeoutMs: number; schedule?: PipelineConnectOptions["schedule"]; ceiling?: PipelineConnectOptions["ceiling"]; clock?: Clock },
    defer: Defer,
    readonly opening?: PipelineOpening,
  ) {
    if (config.instructions !== "") this.history.push({ role: "system", content: config.instructions });
    transcription.on("piece", (piece) => this.heard(piece));
    transcription.on("usage", (usage) => this.transcriberUsage(usage));
    // An `error` alone is nonfatal. Send it to the session owner for logs and the panel, and keep
    // talking. It explains a later `closed` if one arrives.
    transcription.on("error", (error) => this.transcriberError(error));
    transcription.on("closed", (reason) => {
      const last = this.transcriptionError;
      const detail = last === undefined ? "" : `: ${messageOf(last)}`;
      this.fail("transcriber", pieces.transcriber.piece.id, last === undefined ? "unreachable" : failureOf(last), `the transcriber closed during the call (${reason})${detail}`);
    });
    this.openingUsage = fixedUsage.characters > 0 ? fixedUsage : undefined;
    // Schedule the event so the `connect` caller can register handlers before it fires.
    defer(() => {
      if (this.finished) return;
      this.chargeOpening();
      if (config.greeting) this.say(config.greeting);
    });
  }

  /**
   * Charge fixed speech to the call that synthesized it exactly once. Cache hits count as zero
   * characters. A session closed before connecting to the line, during or soon after setup, still
   * emits usage before `closed`, so the ledger reflects the provider cost (3c-2).
   */
  private chargeOpening(): void {
    const spent = this.openingUsage;
    this.openingUsage = undefined;
    if (spent) this.synthesizerUsage(spent.characters, spent.costMicrocents);
  }

  on<K extends keyof VoiceSessionEvents>(event: K, handler: VoiceSessionEvents[K]): void {
    this.emitter.on(event, handler);
  }

  sendAudio(pcm16_8k: Buffer): void {
    if (this.finished) return;
    this.streamStartedAt ??= this.now();
    this.transcription.sendAudio(pcm16_8k);
  }

  sendToolResult(id: string, result: unknown): void {
    if (this.finished) return;
    const pending = this.pendingTools;
    if (!pending?.calls.some((call) => call.id === id) || pending.results.has(id)) {
      this.emitter.emit("error", new Error(`pipeline: result for a tool call that is not pending: ${id}`));
      return;
    }
    pending.results.set(id, toolContent(result));
    if (pending.results.size < pending.calls.length) return;
    this.pendingTools = undefined;
    // Send all results after all calls, in call order. Gemini rejects interleaving (section 3.2).
    for (const call of pending.calls) this.history.push({ role: "tool", toolCallId: call.id, content: pending.results.get(call.id) ?? "" });
    if (this.toolsInterrupted) {
      // The caller spoke over the agent while a tool was running. End this round and use the new
      // speech for the next request, with the tool result and truncated reply in history. If the
      // new caller speech has not arrived, wait for it.
      this.toolsInterrupted = false;
      this.roundOver();
      return;
    }
    this.ask();
  }

  say(text: string): void {
    if (this.finished || text.trim() === "") return;
    const fixed = this.fixedAudio.get(text);
    this.emitter.emit("transcript", { speaker: "agent", text });
    this.remember({ role: "assistant", content: text });
    if (fixed) {
      // Ready from setup. Play it without calling the synthesizer or incurring a new charge.
      this.enqueue(readyUtterance(fixed));
      return;
    }
    const utterance = this.openUtterance();
    utterance.push(text, true);
    utterance.end();
  }

  guide(text: string): void {
    if (!this.finished && text.trim() !== "") this.guidance.push(text);
  }

  closeCallerTurn(): boolean {
    if (this.finished) return false;
    const partial = this.lastPartial;
    if (partial === undefined || partial.trim() === "") return false;
    this.lastPartial = undefined;
    this.forcedPartial = partial;
    // If the guard closes an acknowledgment, add it to history as with its `final` and send no new
    // request.
    if (this.isAgreement(partial.trim())) {
      this.agreed(partial);
      return true;
    }
    this.turnEnded(this.lastPartialEndMs);
    this.userTurn(partial);
    return true;
  }

  async close(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.stopTalking();
    this.chargeOpening();
    await this.transcription.close().catch(() => undefined);
    this.emitter.emit("closed", "client");
  }

  // ---- 1 e 2: o ouvido ----

  private heard(piece: TranscriptPiece): void {
    if (this.finished) return;
    const text = piece.text.trim();
    if (text !== "" && text !== this.lastHeard) {
      this.emitter.emit("callerActivity", { words: true });
      // New caller text during an agent response interrupts it (slice 4). Only text can interrupt
      // in either environment, since transcription has no speech-start signal. Wordless noise never
      // interrupts, with or without `listeningEnvironment: "noisy"` (R11 finding). Short
      // acknowledgments such as "aham" and "sim" do not interrupt (slice 6, R-lista rule). Treat
      // the segment as an acknowledgment until its first unlisted word. If the agent is still
      // responding then, interrupt.
      if (this.output[0]?.reply) {
        if (isAgreementOnly(text, this.config.language)) this.agreementSegment = true;
        else this.interrupt();
      }
    }
    this.lastHeard = text;
    if (!piece.final) {
      this.lastPartial = piece.text;
      this.lastPartialEndMs = piece.endMs;
      return;
    }
    this.lastPartial = undefined;
    this.lastHeard = "";
    const forced = this.forcedPartial;
    this.forcedPartial = undefined;
    const agreement = this.isAgreement(text);
    this.agreementSegment = false;
    // A discarded transcript segment, such as a vocabulary echo, creates no turn or end-of-turn
    // signal. Record the event without text.
    if (piece.discarded) return void this.emitter.emit("transcriptDiscarded", piece.discarded);
    if (text === "") return;
    // A `final` from a segment already closed by the guard does not make a second turn. If it
    // extends the accepted partial, make a turn from the remainder so none of the later speech is
    // lost.
    const said = forced?.trim();
    if (said !== undefined && text.startsWith(said)) {
      const rest = restAfterPartial(said, text);
      if (rest === "") return;
      if (agreement) return this.agreed(rest);
      this.emitter.emit("callerTurnEnded", { source: "transcript" });
      this.userTurn(rest);
      return;
    }
    if (agreement) return this.agreed(piece.text);
    this.emitter.emit("callerTurnEnded", { source: "transcript" });
    this.turnEnded(piece.endMs);
    this.userTurn(piece.text);
  }

  /**
   * Acknowledgment that did not interrupt: only listed words, spoken or started while the agent's
   * response was active.
   */
  private isAgreement(text: string): boolean {
    return (this.agreementSegment || this.output[0]?.reply !== undefined) && isAgreementOnly(text, this.config.language);
  }

  /**
   * An acknowledgment that did not interrupt (slice 6, R-lista rule) enters the transcript and
   * history and goes to the brain with the next request. It does not open a request or end the
   * caller's turn.
   */
  private agreed(text: string): void {
    this.emitter.emit("transcript", { speaker: "user", text });
    const message: BrainChatMessage = { role: "user", content: text };
    this.agreements.add(message);
    this.remember(message);
  }

  // 3.5: latency per turn.

  /**
   * `clock` time in milliseconds. Returns `undefined` when there is no clock and no timing can be
   * measured.
   */
  private now(): number | undefined {
    return this.options.clock?.now().getTime();
  }

  /**
   * Caller speech end from the component's `endMs` on the pipeline clock, or arrival time. Use the
   * latest before requesting the brain. If the service clock would put `endMs` after arrival, use
   * arrival with `endFromArrival` to avoid negative times.
   */
  private turnEnded(endMs: number | undefined): void {
    const arrivedAt = this.now();
    if (arrivedAt === undefined) return;
    const fromStream = endMs === undefined || this.streamStartedAt === undefined ? undefined : this.streamStartedAt + endMs;
    const endFromArrival = fromStream === undefined || fromStream > arrivedAt;
    this.pendingTurn = { endAt: endFromArrival ? arrivedAt : fromStream, arrivedAt, endFromArrival, tool: false, emitted: false };
  }

  /** First response audio delivered. Emit the turn measurement once. */
  private delivered(utterance: Utterance): void {
    const turn = utterance.turn;
    if (!turn || turn.emitted) return;
    turn.emitted = true;
    const at = this.now();
    if (at === undefined || turn.textAskedAt === undefined || turn.firstTextAt === undefined || turn.firstPushAt === undefined) return;
    this.emitter.emit("pipelineTurnLatency", {
      endpointMs: turn.arrivedAt - turn.endAt,
      brainFirstTextMs: turn.firstTextAt - turn.textAskedAt,
      voiceFirstAudioMs: at - turn.firstPushAt,
      totalMs: at - turn.endAt,
      endFromArrival: turn.endFromArrival,
      tool: turn.tool,
    });
  }

  private transcriberError(error: unknown): void {
    if (this.finished) return;
    this.transcriptionError = error;
    const { id } = this.pieces.transcriber.piece;
    this.emitter.emit("error", new PipelinePieceError("transcriber", id, failureOf(error), false, `transcriber: ${messageOf(error)}`));
  }

  private userTurn(text: string): void {
    this.emitter.emit("transcript", { speaker: "user", text });
    if (this.busy) {
      // If the current round was not interrupted, such as a running tool or a response queued
      // behind `say`, wait for it to finish before handling the new speech.
      this.waiting.push({ role: "user", content: text });
      return;
    }
    this.history.push({ role: "user", content: text });
    this.ask();
  }

  private remember(message: BrainChatMessage): void {
    if (this.busy) this.waiting.push(message);
    else this.history.push(message);
  }

  // Brain requests (sections 3 to 5 and 7).

  private ask(): void {
    if (this.finished) return;
    const { piece: brain, apiKey, model } = this.pieces.brain;
    if (!brain.chat) return this.fail("brain", brain.id, "unexpected_response", "the language model does not support chat");
    for (const text of this.guidance.splice(0)) this.history.push({ role: "system", content: text });
    const messages = [...this.history];
    const inputTokens = bytesOf(messages) + (this.config.tools.length > 0 ? bytesOf(this.config.tools) : 0);
    // A waiting speech-end event starts a new turn. A round after a tool call continues the same
    // turn. If a round is already active, this request resumes the brain after its tool call.
    const afterTool = this.busy;
    if (!this.busy) {
      this.roundTurn = this.pendingTurn;
      this.pendingTurn = undefined;
    }
    if (this.overCeiling(inputTokens)) return;
    this.busy = true;
    const turn = this.roundTurn;
    if (turn) turn.askedAt = this.now();
    const chat = brain.chat(
      apiKey,
      { model, messages, tools: this.config.tools, timeoutMs: this.options.brainTimeoutMs, maxTokens: PIPELINE_BRAIN_MAX_TOKENS },
      { fetch: this.options.fetch },
    );
    this.chat = chat;
    const reply: Reply = { text: "", settled: false };
    const calls: BrainToolCall[] = [];
    let utterance: Utterance | undefined;
    let usage: { usage: Usage; estimated: boolean } | undefined;
    let end: { ok: true } | { ok: false; status: number | null } | { cancelled: true } | undefined;
    // Input sent and output received, kept for estimating a request that ends without reported
    // usage.
    const sent = (): Usage => ({
      inputTokens,
      outputTokens: bytesOf(reply.text) + calls.reduce((sum, call) => sum + bytesOf(call.args), 0),
    });
    const charge = (): void => {
      if (usage && end) this.brainUsage(usage.usage, usage.estimated, end, sent);
    };
    chat.on("usage", (value, estimated) => {
      usage = { usage: value, estimated };
      if (this.chat !== chat) end ??= { cancelled: true };
      charge();
    });
    chat.on("text", (delta) => {
      if (this.chat !== chat || this.finished || delta === "") return;
      reply.text += delta;
      // Open speech on the first text so the stream does not sit idle before text arrives and hit
      // `inactivity_timeout`.
      if (!utterance) {
        utterance = this.openUtterance(reply);
        if (turn && turn.firstTextAt === undefined) {
          // The measurement uses the origin of the text that produced the first audio (3.5, slice
          // 3c-2). Audio arrival relative to the end of the round does not decide the flag. Speech
          // before a tool has `tool: false`.
          turn.tool = afterTool;
          turn.textAskedAt = turn.askedAt;
          turn.firstTextAt = this.now();
          turn.firstPushAt = turn.firstTextAt;
          utterance.turn = turn;
        }
      }
      utterance.push(delta, SENTENCE_END.test(delta));
    });
    chat.on("toolCall", (call) => {
      if (this.chat === chat) calls.push(call);
    });
    chat.on("done", () => {
      if (this.chat !== chat) return;
      end = { ok: true };
      charge();
      this.chat = undefined;
      utterance?.end();
      this.answered(reply, calls);
    });
    chat.on("error", (failure, status) => {
      if (this.chat !== chat) return;
      end = { ok: false, status };
      charge();
      this.chat = undefined;
      utterance?.end();
      this.brainFailed(reply, failure, status);
    });
  }

  /**
   * Compare the worst-case request cost with the remaining cap (3.3): estimated input plus
   * `maxTokens` × price. If it exceeds the cap, skip the request and let the session owner play the
   * prepared goodbye. If a cap applies and the model has no price, skip the request too because
   * there is no estimate. Without `ceiling` or a cap, skip the check.
   */
  private overCeiling(inputTokens: number): boolean {
    const remaining = this.options.ceiling?.remainingMicrocents();
    if (remaining === undefined) return false;
    const { price } = this.pieces.brain;
    const worst = price === undefined ? undefined : estimateCostMicrocents(price, { inputTokens, outputTokens: PIPELINE_BRAIN_MAX_TOKENS });
    if (worst !== undefined && worst <= remaining) return false;
    // End this round without a request. Add queued content to history and follow it with the
    // goodbye.
    this.busy = false;
    this.history.push(...this.waiting.splice(0));
    this.options.ceiling?.reached(worst);
    return true;
  }

  private answered(reply: Reply, calls: BrainToolCall[]): void {
    if (this.finished) return;
    this.brainFailures = 0;
    const { text } = reply;
    // Add speech to the transcript after delivery, or add its truncated form on interruption
    // (`settle`). If there is no text, add nothing.
    if (text === "") reply.settled = true;
    if (text !== "" || calls.length > 0) {
      reply.message = calls.length > 0 ? { role: "assistant", content: text, toolCalls: calls } : { role: "assistant", content: text };
      this.history.push(reply.message);
    }
    if (calls.length > 0) {
      this.pendingTools = { calls, results: new Map() };
      for (const call of calls) this.emitter.emit("toolCall", { id: call.id, name: call.name, args: toolArgs(call.args) });
      return;
    }
    this.roundOver();
  }

  private brainFailed(reply: Reply, failure: BrainFailure, status: number | null): void {
    if (this.finished) return;
    const { id } = this.pieces.brain.piece;
    this.brainFailures += 1;
    if (this.brainFailures >= BRAIN_FAILURES_TO_GIVE_UP) return this.fail("brain", id, failure, `the language model failed ${this.brainFailures} times in a row (${failure}, ${status ?? "no response"})`);
    // Keep speech already played in history and emit the transcript when it leaves the queue. Do
    // not execute a tool from a failed round.
    if (reply.text === "") reply.settled = true;
    else {
      reply.message = { role: "assistant", content: reply.text };
      this.history.push(reply.message);
    }
    this.emitter.emit("error", new PipelinePieceError("brain", id, failure, false, `the language model request failed (${failure}, ${status ?? "no response"})`));
    this.roundOver();
    this.say(PIPELINE_BRAIN_RETRY_SPEECH[spokenLanguageOf(this.config.language)]);
  }

  private roundOver(): void {
    this.busy = false;
    const waiting = this.waiting.splice(0);
    this.history.push(...waiting);
    if (waiting.some((message) => message.role === "user" && !this.agreements.has(message))) this.ask();
  }

  // ---- 4 e 6: a voz ----

  private openUtterance(reply?: Reply): Utterance {
    const { piece: synthesizer, apiKey, voiceId, model } = this.pieces.synthesizer;
    const utterance = new LiveUtterance();
    if (reply) utterance.reply = reply;
    this.enqueue(utterance);
    synthesizer.speak({ voiceId, language: this.config.language, ...(model === undefined ? {} : { model }) }, apiKey, { schedule: this.options.schedule }).then(
      (speech) => {
        if (this.finished) return speech.cancel();
        // Register handlers before sending queued text. Usage is emitted at send time, so every
        // event needs a handler first.
        speech.on("audio", (pcm) => this.play(utterance, pcm));
        speech.on("spoken", (chars) => this.spoken(utterance, chars));
        // Emit usage at send time. The provider bills text already sent even after `cancel` on
        // interruption.
        speech.on("usage", (usage) => this.synthesizerUsage(usage.characters, usage.costMicrocents));
        speech.on("done", () => this.utteranceDone(utterance));
        speech.on("error", (error) => {
          // Errors on speech that was cut and detached by an interruption do not end the call.
          if (!utterance.cancelled) this.fail("synthesizer", synthesizer.id, failureOf(error), `synthesizer: ${messageOf(error)}`);
        });
        utterance.opened(speech);
      },
      (error: unknown) => this.fail("synthesizer", synthesizer.id, failureOf(error), `the synthesizer failed to open during the call: ${messageOf(error)}`),
    );
    return utterance;
  }

  /** Play speech items in order. Later items buffer audio until the item in front ends. */
  private enqueue(utterance: Utterance): void {
    this.output.push(utterance);
    if (this.output[0] === utterance) this.drain();
  }

  private play(utterance: Utterance, pcm: Buffer): void {
    // Interrupted speech is already out of the queue, so drop any late audio without buffering it.
    if (this.finished || utterance.cancelled) return;
    if (this.output[0] === utterance) this.deliver(utterance, pcm);
    else utterance.held.push(pcm);
  }

  /**
   * `spoken` follows its audio. If the audio already went out, this is the text the caller already
   * heard.
   */
  private spoken(utterance: Utterance, chars: number): void {
    if (this.finished || utterance.cancelled) return;
    if (this.output[0] === utterance) utterance.heard = chars;
    else utterance.heldSpoken = chars;
  }

  /**
   * Send audio to the session owner, which is the transport. The first audio for a response
   * completes turn latency measurement.
   */
  private deliver(utterance: Utterance, pcm: Buffer): void {
    this.emitter.emit("audio", pcm);
    this.delivered(utterance);
  }

  private utteranceDone(utterance: Utterance): void {
    if (utterance.cancelled) return;
    utterance.finished = true;
    if (this.output[0] === utterance) {
      this.output.shift();
      this.left(utterance);
      this.drain();
    }
  }

  private drain(): void {
    for (let head = this.output[0]; head && !this.finished; head = this.output[0]) {
      for (const pcm of head.held.splice(0)) this.deliver(head, pcm);
      if (head.heldSpoken !== undefined) {
        head.heard = head.heldSpoken;
        head.heldSpoken = undefined;
      }
      if (!head.finished) return;
      this.output.shift();
      this.left(head);
    }
  }

  /** The speech was fully delivered. Use the complete brain response in the transcript. */
  private left(utterance: Utterance): void {
    if (utterance.reply) this.settle(utterance.reply);
  }

  /**
   * Add the response to the transcript once: full text if speech was fully delivered, or the
   * delivered part (`heard`, derived from `spoken`) on interruption or close. When truncated, also
   * replace its history message so the next brain request contains only what the caller heard.
   */
  private settle(reply: Reply, heard?: number): void {
    if (reply.settled) return;
    reply.settled = true;
    const said = heard === undefined ? reply.text : firstCharacters(reply.text, heard).trimEnd();
    if (said.trim() !== "") this.emitter.emit("transcript", { speaker: "agent", text: said });
    if (heard === undefined) return;
    const message = reply.message;
    const index = message ? this.history.indexOf(message) : -1;
    const toolCalls = message?.role === "assistant" ? message.toolCalls : undefined;
    const cut: BrainChatMessage | undefined = toolCalls ? { role: "assistant", content: said, toolCalls } : said === "" ? undefined : { role: "assistant", content: said };
    if (index >= 0) {
      // Drop the message if it has no tools and the caller heard nothing. Some providers reject an
      // empty `assistant` message.
      if (cut) this.history[index] = cut;
      else this.history.splice(index, 1);
    } else if (cut) {
      // A round interrupted mid-request has not entered history yet.
      this.history.push(cut);
    }
    reply.message = cut;
  }

  /**
   * Caller speech interrupted the agent's response (slice 4). Cancel the synthesizer and brain
   * request. Keep the agent's speech in history and transcript only through the delivered audio,
   * and start the next request from what the caller says. Usage includes content already sent to
   * the synthesizer or brain. The synthesizer emits it on send, and the canceled brain reports its
   * usage on cancellation. Text waiting for the synthesizer has not been sent or billed. `say` and
   * fixed speech are not interrupted, so goodbye and silence-guard speech play in full.
   */
  private interrupt(): void {
    this.emitter.emit("interrupted");
    // Stops the open request. Its emitted text is already in the queued speech, since text opens
    // the speech. Drop the remainder.
    const chat = this.chat;
    if (chat) {
      this.chat = undefined;
      chat.cancel();
    }
    const kept: Utterance[] = [];
    for (const utterance of this.output.splice(0)) {
      if (!utterance.reply) {
        kept.push(utterance);
        continue;
      }
      utterance.cancel();
      this.settle(utterance.reply, utterance.heard);
    }
    this.output.push(...kept);
    if (this.pendingTools) this.toolsInterrupted = true;
    else if (this.busy) {
      // The interruption ends the round. Move waiting items into history and use the caller's new
      // speech for the next request, either its final text or the partial closed by the guard.
      this.busy = false;
      this.history.push(...this.waiting.splice(0));
    }
    this.drain();
  }

  private stopTalking(): void {
    const chat = this.chat;
    this.chat = undefined;
    chat?.cancel();
    // Add speech already delivered to the transcript in truncated form before `closed`.
    for (const utterance of this.output.splice(0)) {
      utterance.cancel();
      if (utterance.reply) this.settle(utterance.reply, utterance.heard);
    }
  }

  // 3.4: Failure handling.

  private fail(piece: PipelinePieceKind, id: string, reason: Failure, message: string): void {
    if (this.finished) return;
    this.finished = true;
    this.stopTalking();
    // The failure or transfer speech is already prepared and can play even if the synthesizer is
    // down.
    const text = this.failureSpeech;
    const speech = this.fixedAudio.get(text);
    if (speech) {
      this.emitter.emit("transcript", { speaker: "agent", text });
      this.emitter.emit("audio", speech);
    }
    this.chargeOpening();
    this.emitter.emit("error", new PipelinePieceError(piece, id, reason, true, message));
    if (piece === "transcriber") return void this.emitter.emit("closed", "failed");
    // Close transcription before `closed` so its final usage can still be counted, including when
    // its `close()` reports usage afterward. Use a deadline so an unresponsive part cannot hold the
    // session open.
    let cancel: () => void = () => undefined;
    const deadline = new Promise<void>((resolve) => {
      const schedule = this.options.schedule ?? ((fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      });
      cancel = schedule(resolve, TRANSCRIBER_CLOSE_MS);
    });
    void Promise.race([this.transcription.close().catch(() => undefined), deadline]).then(() => {
      cancel();
      this.emitter.emit("closed", "failed");
    });
  }

  // 3.3: cost per component.

  private transcriberUsage(usage: Usage): void {
    const { piece } = this.pieces.transcriber;
    this.emitter.emit("pieceUsage", { piece: "transcriber", id: piece.id, usage, costMicrocents: estimateCostMicrocents(piece.pricing, usage), estimated: false });
  }

  private synthesizerUsage(characters: number, costMicrocents: number | undefined): void {
    this.emitter.emit("pieceUsage", synthesizerLine(this.pieces.synthesizer, characters, costMicrocents));
  }

  /**
   * Brain request cost (section 3.2). An HTTP refusal outside 2xx with `{}` is measured zero. For
   * any other ending, `{}` means usage was not reported, such as with Anthropic cache writes. When
   * the price is known, estimate from sent and received bytes at one token per byte (Jev's rule).
   * If price is unknown the cost is absent (unmeasured). The session refuses to open an unpriced
   * component (`pipeline_piece_unpriced`), so that case can occur only when another caller opens
   * without this check.
   */
  private brainUsage(usage: Usage, estimated: boolean, end: { ok: true } | { ok: false; status: number | null } | { cancelled: true }, sent: () => Usage): void {
    const { piece, model, price } = this.pieces.brain;
    const refused = "ok" in end && !end.ok && end.status !== null && (end.status < 200 || end.status >= 300);
    const declared = typeof usage.inputTokens === "number";
    if (refused && !declared) return this.emitter.emit("pieceUsage", { piece: "brain", id: piece.id, model, usage, costMicrocents: 0, estimated });
    const counted = declared ? usage : sent();
    const cost = price === undefined ? undefined : estimateCostMicrocents(price, counted);
    this.emitter.emit("pieceUsage", { piece: "brain", id: piece.id, model, usage: counted, ...(cost === undefined ? {} : { costMicrocents: cost }), estimated: estimated || !declared });
  }
}

/** Synthesizer cost row: sent characters at the model's rate, or no cost when unmeasured. */
function synthesizerLine(synthesizer: PipelinePieces["synthesizer"], characters: number, costMicrocents: number | undefined): PieceUsageLine {
  return {
    piece: "synthesizer",
    id: synthesizer.piece.id,
    model: synthesizer.model ?? synthesizer.piece.defaultModel,
    usage: {},
    characters,
    ...(costMicrocents === undefined ? {} : { costMicrocents }),
    estimated: true,
  };
}

export function createPipelineEngine(engineOptions: PipelineEngineOptions = {}): PipelineEngine {
  const defer = engineOptions.defer ?? ((task) => void setImmediate(task));
  return {
    id: "pipeline",
    label: "Pipeline (transcription, language model, and voice)",
    provider: "pipeline",
    // Each component declares its processing location. The engine itself does not send data to a
    // processing location.
    processingLocation: { kind: "undeclared" },
    // The engine uses no own key. Each component brings its key in `PipelineConnectOptions`.
    keyless: true,
    // Builds components for `agents.pipeline`. This is never an agent's `engine`.
    assembled: true as const,
    pricing: { centsPerMinute: 0, checkedOn: "2026-11-23", source: "pipeline: each component reports its cost through the pieceUsage event" },
    async connect(config, _apiKey, options) {
      const pieces = options?.pieces;
      if (!pieces || !options.organizationId) throw new Error("pipeline: connect requires the components and organization (PipelineConnectOptions)");
      if (!pieces.brain.piece.chat) throw new PipelineOpenError("brain", pieces.brain.piece.id, "unexpected_response", [], `pipeline: language model ${pieces.brain.piece.id} does not support chat`);
      const { transcriber, synthesizer } = pieces;
      const timing = { schedule: options.schedule, readyTimeoutMs: options.readyTimeoutMs };
      const { clock } = options;
      // If the session transfers on failure, prepare transfer speech in place of failure speech.
      const failureSpeech = (options.transferOnFailure === true ? PIPELINE_TRANSFER_SPEECH : PIPELINE_FAILURE_SPEECH)[spokenLanguageOf(config.language)];
      const now = clock ? (): number => clock.now().getTime() : undefined;
      const startedAt = now?.();
      // End time of each startup stage on the session's clock (see the credential note).
      const ended: { transcriber?: number; fixed?: number } = {};
      // Open both components concurrently. If either refuses, startup fails and the other closes.
      const [heard, fixed] = await Promise.allSettled([
        transcriber.piece.connect({ language: config.language, vocabulary: (config.vocabulary ?? []).slice(0, transcriber.piece.maxVocabulary) }, transcriber.apiKey, timing).finally(() => (ended.transcriber = now?.())),
        prepareFixedSpeech(
          synthesizer.piece,
          options.organizationId,
          { voiceId: synthesizer.voiceId, language: config.language, ...(synthesizer.model === undefined ? {} : { model: synthesizer.model }) },
          [failureSpeech, ...(options.fixedSpeech ?? [])],
          synthesizer.apiKey,
          { schedule: options.schedule, ...(engineOptions.fixedSpeechCache ? { cache: engineOptions.fixedSpeechCache } : {}), ...(now ? { now } : {}) },
        ).finally(() => (ended.fixed = now?.())),
      ]);
      if (heard.status === "rejected" || fixed.status === "rejected") {
        if (heard.status === "fulfilled") await heard.value.close().catch(() => undefined);
        // Fixed speech already synthesized before another component refused has incurred cost, so
        // include it with the refusal.
        const spent: PieceUsageLine[] = [];
        if (fixed.status === "fulfilled" && fixed.value.usage.characters > 0) spent.push(synthesizerLine(synthesizer, fixed.value.usage.characters, fixed.value.usage.costMicrocents));
        if (heard.status === "rejected") throw new PipelineOpenError("transcriber", transcriber.piece.id, failureOf(heard.reason), spent, `transcriber: ${messageOf(heard.reason)}`);
        const reason: unknown = (fixed as PromiseRejectedResult).reason;
        throw new PipelineOpenError("synthesizer", synthesizer.piece.id, failureOf(reason), spent, `voz: ${messageOf(reason)}`);
      }
      const doneAt = now?.();
      const opening: PipelineOpening | undefined =
        startedAt === undefined || doneAt === undefined || ended.transcriber === undefined || ended.fixed === undefined
          ? undefined
          : {
              transcriberMs: ended.transcriber - startedAt,
              fixedSpeechMs: ended.fixed - startedAt,
              keyCheckMs: fixed.value.keyCheckMs ?? null,
              fixedSpeech: new Set([failureSpeech, ...(options.fixedSpeech ?? [])]).size,
              fromCache: fixed.value.cached,
              totalMs: doneAt - startedAt,
            };
      return new PipelineSession(
        config,
        pieces,
        heard.value,
        fixed.value.audio,
        failureSpeech,
        fixed.value.usage,
        { fetch: engineOptions.fetch, brainTimeoutMs: engineOptions.brainTimeoutMs ?? BRAIN_TIMEOUT_MS, schedule: options.schedule, ceiling: options.ceiling, clock },
        defer,
        opening,
      );
    },
    async checkKey() {
      // Each component verifies its own key. The engine has no key.
      return { result: "not_needed" };
    },
  };
}

/**
 * Default engine discovered by `loadEngines()` has no options. Each call creates a session with its
 * own `createPipelineEngine` options.
 */
export default createPipelineEngine();
