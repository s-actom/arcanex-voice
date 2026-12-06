/**
 * OpenAI streaming transcription (`gpt-4o-mini-transcribe`) over WebSocket. The provisional
 * pipeline transcriber (slice 6, part 1, DESA-398 decision 2 option B). Uses the same model as OpenAI
 * Realtime in a transcription-only session until the R12 measurements select a model.
 *
 * Shares the organization's OpenAI Realtime engine key (`engine.openai-realtime.api_key` in
 * `keySetting`). There is no new key to save. Opening requires the section 9.1 confirmation
 * (`transcriber.openai.consent`) because caller audio goes to OpenAI, as with the voice in slice 1b.
 *
 * Official documentation consulted on 2026-11-26:
 * - https://developers.openai.com/api/docs/guides/realtime-transcription:
 *   `wss://api.openai.com/v1/realtime?intent=transcription` without `model` in the URL,
 *   `session.update` with `session.type: "transcription"`, and events
 *   `conversation.item.input_audio_transcription.delta` and `.completed`.
 * - https://developers.openai.com/api/reference/resources/realtime/client-events:
 *   `audio.input.format` accepts `audio/pcmu` (G.711 μ-law), `transcription.model` accepts
 *   `gpt-4o-mini-transcribe`, `transcription.language` is ISO-639-1, and `transcription.prompt`
 *   is free text for the `gpt-4o-transcribe` family. `turn_detection` uses `server_vad` with
 *   `silence_duration_ms` defaulting to 500.
 * - https://developers.openai.com/api/reference/resources/realtime/server-events: `session.updated`,
 *   `input_audio_buffer.speech_started.audio_start_ms`, `.speech_stopped.audio_end_ms`,
 *   `.committed.item_id`, and `.completed` with `transcript` and `usage` in tokens
 *   (`{ input_tokens, output_tokens }`) or duration (`{ seconds }`). `.failed` carries `error`.
 *   `error` has `code`, `type`, and `message`.
 * - https://developers.openai.com/api/docs/pricing: `TRANSCRIBE_PRICING`, the same rate as the engine uses.
 *
 * Server speech detection (`server_vad`) closes each caller turn as an item. Receive its text via
 * accumulated `delta` partials and a `completed` final. Deliver items in closing order. A later
 * item's partial waits for the preceding final because the pipeline handles one segment at a time.
 * `startMs` comes from `audio_start_ms`. `endMs` is `audio_end_ms` minus the `SILENCE_MS` detection
 * delay because `audio_end_ms` includes the silence in the reference. On `failed`, emit a nonfatal
 * `error` and an empty final for the item.
 *
 * Ambiguous audio such as noise or breathing can make the model echo its vocabulary `prompt` rather
 * than transcribe the caller. Emit an empty final with `discarded`, omitting its text. Stop the item's
 * partials at the delta that completes `echoesTranscriptionPrompt`. Previously emitted partials
 * remain (DESA-588).
 *
 * Each `completed` emits its own usage: tokens if reported, seconds if duration is reported, or the
 * item's measured speech seconds at the per-minute rate when `usage` is absent.
 *
 * The initial review made no authenticated live requests. It left open whether the model sends
 * `delta` before `completed`, and delay from end of speech to final delivery (R12 p95 target 700 ms,
 * unmeasured). It also did not confirm `session.updated` as transcription session confirmation,
 * `audio/pcmu` at 8 kHz in that session (guide shows `audio/pcm` at 24 kHz, reference lists all
 * three formats), or vocabulary `prompt` effect and length limit on `gpt-4o-mini-transcribe`.
 */
import WebSocket from "ws";
import { z } from "zod";
import { byStatus, checkKeyOverHttp } from "../key-check";
import { pcm16ToUlaw } from "../resample";
import {
  EngineTimeoutError,
  TranscriberOpenError,
  type EnginePricing,
  type KeyCheckResult,
  type StreamingTranscriber,
  type StreamingTranscription,
  type StreamingTranscriptionEvents,
  type TranscriptPiece,
  type Usage,
} from "../types";
import { echoesTranscriptionPrompt, transcriptionPromptOf, transcriptWords } from "../vocabulary";

const DEFAULT_BASE_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
const DEFAULT_API_URL = "https://api.openai.com/v1";
const MODEL = "gpt-4o-mini-transcribe";
const READY_TIMEOUT_MS = 10_000;
/** Silence the server waits before closing a turn, set explicitly to the documented default. */
const SILENCE_MS = 500;
/** Organization key for this component, shared with the OpenAI Realtime engine. */
const KEY_SETTING = "engine.openai-realtime.api_key";

// gpt-4o-mini-transcribe, in the pricing page's "Transcription" section (same row checked on
// 2026-11-13 for OpenAI Realtime): US$1.25 input and US$5.00 output per million tokens, with an
// estimate of US$0.003 per minute. The row does not separate audio and text input.
const PRICING: EnginePricing = {
  centsPerMillionInputTokens: 125,
  centsPerMillionOutputTokens: 500,
  centsPerMinute: 0.3,
  checkedOn: "2026-11-13",
  source: "https://developers.openai.com/api/docs/pricing",
};

const usageSchema = z.union([
  z.object({ type: z.literal("tokens"), input_tokens: z.number(), output_tokens: z.number() }),
  z.object({ type: z.literal("duration"), seconds: z.number() }),
]);

const serverEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.updated") }),
  z.object({ type: z.literal("input_audio_buffer.speech_started"), audio_start_ms: z.number() }),
  z.object({ type: z.literal("input_audio_buffer.speech_stopped"), audio_end_ms: z.number() }),
  z.object({ type: z.literal("input_audio_buffer.committed"), item_id: z.string() }),
  z.object({ type: z.literal("conversation.item.input_audio_transcription.delta"), item_id: z.string(), delta: z.string().optional() }),
  z.object({ type: z.literal("conversation.item.input_audio_transcription.completed"), item_id: z.string(), transcript: z.string(), usage: usageSchema.optional().catch(undefined) }),
  z.object({ type: z.literal("conversation.item.input_audio_transcription.failed"), item_id: z.string(), error: z.object({ message: z.string().optional() }).optional() }),
  z.object({ type: z.literal("error"), error: z.object({ code: z.string().nullish(), type: z.string().nullish(), message: z.string() }) }),
]);

/** OpenAI-specific errors. Low credit and unsupported country do not indicate a bad key. */
const BILLING = new Set(["insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_usage_limit_exceeded"]);
const failureOf = (error: { code?: string | null; type?: string | null }): Exclude<KeyCheckResult, "accepted" | "not_needed"> => {
  if (error.code === "invalid_api_key") return "rejected";
  if (BILLING.has(error.code ?? "") || BILLING.has(error.type ?? "")) return "no_credit";
  if (error.code === "unsupported_country_region_territory") return "region_unavailable";
  if (error.code === "rate_limit_exceeded") return "rate_limited";
  if (error.type === "server_error") return "provider_error";
  return "unexpected_response";
};
const classifyHttp = (status: number, body: unknown): KeyCheckResult | undefined => {
  const error = z.object({ error: z.object({ code: z.string().nullish(), type: z.string().nullish() }) }).safeParse(body).data?.error;
  if (!error) return undefined;
  if (status === 429 && (BILLING.has(error.code ?? "") || BILLING.has(error.type ?? ""))) return "no_credit";
  if (status === 403 && error.code === "unsupported_country_region_territory") return "region_unavailable";
  return undefined;
};

/**
 * `echoed`: this item's accumulated text already echoes the `prompt`, so stop emitting its
 * partials.
 */
type Item = { id: string; startMs?: number; endMs?: number; text: string; echoed?: boolean; final?: TranscriptPiece; usage?: Usage };
type AnyHandler = (...args: unknown[]) => void;

class OpenAITranscription implements StreamingTranscription {
  private readonly handlers = new Map<keyof StreamingTranscriptionEvents, AnyHandler[]>();
  /** Server-ordered closed items that have not yet been emitted as final. */
  private readonly items: Item[] = [];
  private speechStartMs: number | undefined;
  private speechEndMs: number | undefined;
  private finished = false;
  private closedByClient = false;
  private lastError: Error | undefined;

  constructor(
    private readonly ws: WebSocket,
    /** Vocabulary passed in `prompt`. Its echo is not caller speech. */
    private readonly vocabulary: readonly string[],
  ) {}

  on<K extends keyof StreamingTranscriptionEvents>(event: K, handler: StreamingTranscriptionEvents[K]): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler as AnyHandler]);
  }

  sendAudio(pcm16_8k: Buffer): void {
    // The bridge can still send audio after the socket closes. Drop it because there is no
    // receiver.
    if (this.finished || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: pcm16ToUlaw(pcm16_8k).toString("base64") }));
  }

  close(): Promise<void> {
    if (this.finished) return Promise.resolve();
    this.closedByClient = true;
    const closed = new Promise<void>((resolve) => this.ws.once("close", () => resolve()));
    this.ws.close();
    return closed;
  }

  /** A decoded server message. Ignore it if the shape is invalid. */
  receive(raw: unknown): void {
    const parsed = serverEvent.safeParse(raw);
    if (!parsed.success || this.finished) return;
    const event = parsed.data;
    switch (event.type) {
      case "input_audio_buffer.speech_started":
        this.speechStartMs = event.audio_start_ms;
        return;
      case "input_audio_buffer.speech_stopped":
        this.speechEndMs = Math.max(this.speechStartMs ?? 0, event.audio_end_ms - SILENCE_MS);
        return;
      case "input_audio_buffer.committed":
        this.item(event.item_id);
        return;
      case "conversation.item.input_audio_transcription.delta": {
        const item = this.item(event.item_id);
        item.text += event.delta ?? "";
        // Suppress vocabulary echo starting at the delta that completes it, even for partials.
        // Earlier emissions remain.
        if (!item.echoed && echoesTranscriptionPrompt(item.text, this.vocabulary)) item.echoed = true;
        if (item === this.items[0] && !item.echoed && item.text.trim() !== "") this.emit("piece", this.piece(item, false));
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const item = this.item(event.item_id);
        // Emit a `prompt` echo as an empty flagged final event without the text. Report usage as
        // usual.
        if (echoesTranscriptionPrompt(event.transcript, this.vocabulary)) {
          item.text = "";
          item.final = { ...this.piece(item, true), discarded: { reason: "echoed_vocabulary", words: transcriptWords(event.transcript).length } };
        } else {
          item.text = event.transcript;
          item.final = this.piece(item, true);
        }
        item.usage = this.usageOf(item, event.usage);
        return this.deliver();
      }
      case "conversation.item.input_audio_transcription.failed": {
        const item = this.item(event.item_id);
        this.emit("error", new Error(`OpenAI transcription: the item failed (${event.error?.message ?? "no detail"})`));
        item.text = "";
        item.final = this.piece(item, true);
        return this.deliver();
      }
      case "error":
        // A server error on an open session is nonfatal under the contract. Only closing ends the
        // flow.
        this.lastError = new TranscriberOpenError(failureOf(event.error), `OpenAI transcription: ${event.error.message}`);
        this.emit("error", this.lastError);
        return;
      case "session.updated":
        return;
    }
  }

  /** A socket close the client did not request emits `error` and `closed`. */
  ended(detail: string): void {
    if (this.finished) return;
    this.finished = true;
    if (this.closedByClient) return this.emit("closed", "client");
    this.emit("error", this.lastError ?? new Error(`OpenAI transcription: the connection dropped (${detail})`));
    this.emit("closed", "socket_closed");
  }

  /** Item by ID, created on the first event, with speech boundaries supplied by the server. */
  private item(id: string): Item {
    const known = this.items.find((item) => item.id === id);
    if (known) return known;
    const created: Item = { id, text: "", ...(this.speechStartMs !== undefined && { startMs: this.speechStartMs }), ...(this.speechEndMs !== undefined && { endMs: this.speechEndMs }) };
    this.speechStartMs = undefined;
    this.speechEndMs = undefined;
    this.items.push(created);
    return created;
  }

  private piece(item: Item, final: boolean): TranscriptPiece {
    return { text: item.text, final, alternatives: [], ...(item.startMs !== undefined && { startMs: item.startMs }), ...(item.endMs !== undefined && { endMs: item.endMs }) };
  }

  /**
   * Without `usage`, use the item's speech duration at the per-minute rate. If start or end is
   * missing, cost is unmeasured.
   */
  private usageOf(item: Item, usage: z.infer<typeof usageSchema> | undefined): Usage | undefined {
    if (usage?.type === "tokens") return { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
    if (usage?.type === "duration") return { seconds: usage.seconds };
    if (item.startMs !== undefined && item.endMs !== undefined) return { seconds: (item.endMs + SILENCE_MS - item.startMs) / 1000 };
    return undefined;
  }

  /** Emit completed items from the front in order, then any partial from the next item. */
  private deliver(): void {
    for (let head = this.items[0]; head?.final; head = this.items[0]) {
      this.items.shift();
      if (head.usage) this.emit("usage", head.usage);
      this.emit("piece", head.final);
      if (this.finished) return;
      const next = this.items[0];
      if (next && !next.final && !next.echoed && next.text.trim() !== "") this.emit("piece", this.piece(next, false));
    }
  }

  private emit<K extends keyof StreamingTranscriptionEvents>(event: K, ...args: Parameters<StreamingTranscriptionEvents[K]>): void {
    for (const handler of this.handlers.get(event) ?? []) {
      try {
        handler(...args);
      } catch (cause) {
        // A listener exception must not break the stream. If the error handler itself fails, there
        // is no other handler to notify.
        if (event !== "error") this.emit("error", cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
  }
}

/** Startup refusal reason: HTTP handshake status if available, or timeout. */
const openFailure = (error: unknown): Exclude<KeyCheckResult, "accepted" | "not_needed"> => {
  if (error instanceof TranscriberOpenError) return error.result;
  if (error instanceof EngineTimeoutError) return "unreachable";
  const status = /Unexpected server response: (\d{3})/.exec(error instanceof Error ? error.message : "")?.[1];
  if (status === undefined) return "unreachable";
  const result = byStatus(Number(status));
  return result === "accepted" || result === "not_needed" ? "unexpected_response" : result;
};

const transcriber: StreamingTranscriber = {
  id: "openai",
  label: "OpenAI (gpt-4o-mini-transcribe)",
  provider: "openai",
  // Same as OpenAI Realtime. OpenAI documents data residency by project. The installation uses the
  // standard API without choosing a regional project
  // (developers.openai.com/api/docs/guides/your-data, consulted 12/11/2026).
  processingLocation: { kind: "undeclared" },
  pricing: PRICING,
  keySetting: KEY_SETTING,
  // The `prompt` is free text and the reference publishes no cap. Use the same cap as the
  // simulator.
  maxVocabulary: 100,

  async connect(config, apiKey, options = {}) {
    const ws = new WebSocket(options.baseUrl ?? DEFAULT_BASE_URL, { headers: { Authorization: `Bearer ${apiKey}` } });
    const session = new OpenAITranscription(ws, config.vocabulary);
    const timeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    let ready = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = (options.schedule ?? ((fn, ms) => {
          const handle = setTimeout(fn, ms);
          return () => clearTimeout(handle);
        }))(() => {
          ws.terminate();
          reject(new EngineTimeoutError(`OpenAI transcription: no confirmed session in ${timeoutMs / 1000} s`));
        }, timeoutMs);
        let lastError: Error | undefined;
        ws.on("error", (error) => (lastError = error));
        ws.on("open", () => {
          const language = config.language.split("-")[0] ?? config.language;
          const prompt = transcriptionPromptOf(config.vocabulary);
          ws.send(
            JSON.stringify({
              type: "session.update",
              session: {
                type: "transcription",
                audio: {
                  input: {
                    format: { type: "audio/pcmu" },
                    transcription: { model: MODEL, language, ...(prompt !== undefined && { prompt }) },
                    turn_detection: { type: "server_vad", silence_duration_ms: SILENCE_MS },
                  },
                },
              },
            }),
          );
        });
        ws.on("message", (data) => {
          let message: unknown;
          try {
            message = JSON.parse(data.toString());
          } catch {
            return; // A non-JSON frame is outside the protocol.
          }
          if (!ready) {
            const event = serverEvent.safeParse(message).data;
            if (event?.type === "session.updated") {
              ready = true;
              cancel();
              return resolve();
            }
            if (event?.type === "error") {
              cancel();
              ws.terminate();
              return reject(new TranscriberOpenError(failureOf(event.error), `OpenAI transcription: ${event.error.message}`));
            }
            return;
          }
          session.receive(message);
        });
        ws.on("close", (code, reason) => {
          const detail = [lastError?.message, `code ${code}`, reason.toString()].filter(Boolean).join("; ");
          if (ready) return session.ended(detail);
          cancel();
          reject(lastError ?? new Error(`OpenAI transcription: could not connect (${detail})`));
        });
      });
    } catch (error) {
      if (error instanceof TranscriberOpenError) throw error;
      throw new TranscriberOpenError(openFailure(error), error instanceof Error ? error.message : String(error));
    }
    return session;
  },

  checkKey(apiKey, options = {}) {
    return checkKeyOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/models/${encodeURIComponent(MODEL)}`,
        headers: { Authorization: `Bearer ${apiKey}` },
        model: MODEL,
        accepted: z.object({ id: z.string(), object: z.literal("model") }),
        classify: classifyHttp,
      },
      options,
    );
  },
};

export default transcriber;
