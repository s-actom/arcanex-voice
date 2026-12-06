/**
 * OpenAI Realtime engine over WebSocket.
 *
 * Official documentation consulted on 2026-11-10:
 * - https://developers.openai.com/api/docs/api-reference/realtime (URL, authentication, session.update,
 *   audio formats, voices, client events)
 * - https://developers.openai.com/api/reference/resources/realtime/server-events (server events and fields)
 * - https://developers.openai.com/api/docs/guides/realtime-conversations (audio, tool calls, interruptions)
 * - https://developers.openai.com/api/docs/pricing (pricing)
 *
 * Key checks (`checkKey`), consulted on 2026-11-12:
 * - https://developers.openai.com/api/reference/resources/models/methods/retrieve: `GET /v1/models/{model}`
 *   with `Authorization: Bearer` reads `id`, `object: "model"`, `created`, and `owned_by` without generation.
 * - https://developers.openai.com/api/docs/guides/error-codes: 401 invalid or revoked key, 403
 *   unsupported country, 429 rate limit or exhausted credit or budget based on `error.code`, and
 *   5xx provider errors. A new key would not fix a 403 for an unsupported country, so return a separate result.
 * Neither the model page nor the pricing pages state a price for this request.
 *
 * Agent vocabulary, consulted on 2026-11-13:
 * - https://developers.openai.com/api/docs/api-reference/realtime: `RealtimeAudioConfig.input.transcription.prompt`
 *   takes a keyword list for `whisper-1` and free text for `gpt-4o-transcribe` and variants. It applies to
 *   side transcription. The voice model has no vocabulary field, so terms also go in `instructions`
 *   via `instructionsWithVocabulary`.
 * - The `keywords` field in developers.openai.com/api/docs/guides/realtime-transcription is only for
 *   `type: "transcription"` sessions with `gpt-live-transcribe`. This engine uses `type: "realtime"`.
 *
 * Noisy mode (`listeningEnvironment: "noisy"`), consulted on 2026-11-14 for the GA session shape
 * (`session.type: "realtime"`, fields in `session.audio.input`):
 * - https://developers.openai.com/api/docs/api-reference/realtime: `RealtimeAudioConfig.input.noise_reduction`
 *   takes `{ type: "near_field" | "far_field", strength: 0..1 }`. `strength` defaults to 1, and
 *   `near_field` is for a microphone close to the mouth.
 * - https://developers.openai.com/api/docs/guides/realtime-vad: `audio.input.turn_detection` with
 *   `type: "semantic_vad"`, `eagerness: "auto"` (default, same as `medium`), `create_response`,
 *   and `interrupt_response`.
 * No live check confirmed the combination or its effect on a noisy call. The slice 5 bench measures it.
 *
 * The API accepts G.711 μ-law (`audio/pcmu`, 8 kHz) in and out, so the call does not need resampling.
 * Initial verification made no authenticated live calls. It left the following open:
 * - The `audio/pcmu` reference omits sample rate. G.711 defines 8 kHz.
 * - `gpt-4o-mini-transcribe` is listed as accepted for caller transcription.
 * - A model read might return 404 for a key without access, but the error page does not list 404.
 * - A model read might not check available credit. An accepted key is no guarantee of credit.
 * - Impact of `transcription.prompt` on `gpt-4o-mini-transcribe`. The reference only describes this
 *   for `whisper-1` and `gpt-4o-transcribe`. It publishes no `transcription.prompt` size limit.
 *
 * Speech activity and forced turn end (`callerActivity`, `closeCallerTurn`), consulted on 2026-11-14:
 * - https://developers.openai.com/api/docs/api-reference/realtime: `input_audio_buffer.speech_started`,
 *   `conversation.item.input_audio_transcription.delta`, `input_audio_buffer.commit`, `response.create`,
 *   and `input_audio_buffer.committed` with `item_id`. Transcription "runs asynchronously with
 *   Response creation, so this event may come before or after the Response events".
 * - https://developers.openai.com/api/docs/guides/realtime-vad: `server_vad`.
 * The server was not checked live for `input_audio_transcription.delta` before the turn end (the
 * reference suggests none, so the guard has a no-words deadline), or for closing a turn with
 * `input_audio_buffer.commit` during server speech detection. When the response is active or its
 * item is closed, `closeCallerTurn` sends nothing. A `commit` "will produce an error if the input
 * audio buffer is empty", and a response is already on its way. Return `false` so that unforced,
 * slow response still counts toward turn latency.
 *
 * Caller turn end (`callerTurnEnded`) for turn latency uses `input_audio_buffer.speech_stopped`,
 * paired with `speech_started` in `server_vad`. The server events reference, checked on 2026-11-21
 * at https://developers.openai.com/api/reference/resources/realtime/server-events, defines
 * `audio_end_ms`: "Milliseconds since the session started when speech stopped. This will correspond
 * to the end of audio sent to the model, and thus includes the `min_silence_duration_ms` configured
 * in the Session." The event arrives after the provider's end-detection silence, which this measure
 * excludes. Use event arrival on the measuring clock without reading `audio_end_ms`.
 *
 * Truncation after interruption (`played`), consulted on 2026-11-20:
 * - https://developers.openai.com/api/reference/resources/realtime/client-events:
 *   `conversation.item.truncate` with `item_id`, `content_index: 0`, and integer `audio_end_ms`.
 *   "audio_end_ms greater than the actual audio duration" returns `error`. Truncation removes
 *   unheard text from context.
 * - https://developers.openai.com/api/reference/resources/realtime/server-events:
 *   `response.output_audio.delta` includes `item_id`.
 * Track where each item starts in emitted audio milliseconds. The bridge reports how much it played.
 * Cut at the first item it did not play in full. Live verification did not establish whether the
 * server's item duration matches its `audio/pcmu` bytes at 8 per millisecond.
 *
 * Agent guidance (`guide`), consulted on 2026-11-17:
 * - https://developers.openai.com/api/docs/api-reference/realtime: `conversation.item.create` with
 *   `{ type: "message", role: "system", content: [{ type: "input_text", text }] }`. The `system`
 *   role "can be used to provide additional context or instructions to the model" and is
 *   recommended "for smaller updates" in place of replacing instructions.
 * - https://developers.openai.com/api/docs/guides/realtime-conversations: `response.create` starts a response.
 * `guide` sends the item without `response.create`. If a response is active, wait for `response.done`
 * and send all queued guidance in order so it does not appear mid-speech. No live check verified that
 * the item alone never elicits a response or whether it slows the next response.
 */
import { z } from "zod";
import { SessionEmitter } from "../emitter";
import { awaitSessionReady, openProviderSocket } from "../provider-socket";
import { pcm16ToUlaw, ulawToPcm16 } from "../resample";
import { echoesTranscriptionPrompt, instructionsWithVocabulary, transcriptionPromptOf, transcriptWords } from "../vocabulary";
import { checkKeyOverHttp } from "../key-check";
import { ANALYSIS_SCHEMA, analysisPrompt } from "../analysis";
import { classifyOptionsFor, classifyOutcomeOverHttp, readClassifyText, transcribeOverHttp } from "../outcome-over-http";
import { OUTCOME_GUESS_SCHEMA, outcomePrompt } from "../outcome";
import type { ClassifyOptions, EnginePricing, KeyCheckResult, RecordingTranscriber, SideUsageLine, Usage, VoiceEngine, VoiceSession } from "../types";

const DEFAULT_BASE_URL = "wss://api.openai.com/v1/realtime";
const DEFAULT_API_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-realtime-2.1";
const DEFAULT_VOICE = "marin";
// Text model for classifying call outcomes. Low cost and structured output, verified on 2026-11-13.
// `gpt-5-mini` is scheduled for retirement, so use nano by default. Change the model and its price
// together in a release because the measured price applies only to the named model.
const OUTCOME_MODEL = "gpt-5-nano";
// gpt-5-nano per million tokens: US$0.05 input, US$0.005 cached input, and US$0.40 output. Output
// includes reasoning in `completion_tokens`.
const OUTCOME_PRICING: EnginePricing = {
  centsPerMillionInputTokens: 5,
  centsPerMillionCachedInputTokens: 0.5,
  centsPerMillionOutputTokens: 40,
  checkedOn: "2026-11-13",
  source: "https://developers.openai.com/api/docs/pricing",
};
// Rates charged by this engine for classification models, using only prices verified on the
// provider's page. A model outside the table needs a custom endpoint whose provider sets the price.
// Without such an endpoint, saving refuses it and a previously saved value falls back to the listed
// model. The table keeps costs tied to known rates.
const OUTCOME_PRICING_BY_MODEL = new Map<string, EnginePricing>([[OUTCOME_MODEL, OUTCOME_PRICING]]);
// Operator-selected model served by a compatible endpoint. The project has no price table for it,
// so record token usage in the ledger and leave the cost at zero until that model is measured.
const OUTCOME_PRICING_UNKNOWN: EnginePricing = {
  centsPerMillionInputTokens: 0,
  centsPerMillionCachedInputTokens: 0,
  centsPerMillionOutputTokens: 0,
  checkedOn: "2026-11-14",
  source: "unmeasured: the price of a configured model is not known to the project",
};
// Model that transcribes caller speech live and the recording afterward.
const TRANSCRIBE_MODEL = "gpt-4o-mini-transcribe";
/**
 * Starting settings for a noisy environment (the slice 5 bench may change them). Use near-field
 * noise reduction, as for a phone microphone, and semantic end-of-turn detection (`semantic_vad`)
 * so it does not wait for background noise to stop. The provider handles actual interruptions.
 */
const NOISY_INPUT = {
  noise_reduction: { type: "near_field" },
  turn_detection: { type: "semantic_vad", eagerness: "auto", create_response: true, interrupt_response: true },
} as const;

// gpt-4o-mini-transcribe, from the pricing page's "Transcription" section (checked on 2026-11-13):
// US$1.25 input and US$5.00 output per million tokens, with an estimate of US$0.003 per minute.
// Pricing does not distinguish audio from text input, so use the same rate. Use the per-minute rate
// only when token usage is unavailable (`usage.type: "duration"` or missing `usage`).
const TRANSCRIBE_PRICING: EnginePricing = {
  centsPerMillionInputTokens: 125,
  centsPerMillionOutputTokens: 500,
  centsPerMinute: 0.3,
  checkedOn: "2026-11-13",
  source: "https://developers.openai.com/api/docs/pricing",
};
// The speech-to-text guide says "Files can be up to 25 MB"
// (developers.openai.com/api/docs/guides/speech-to-text, checked on 2026-11-13). Use decimal units,
// the smaller interpretation of "MB". One side at 8 kHz consumes 16 kB/s, or roughly 26 minutes.
const TRANSCRIBE_MAX_BYTES = 25_000_000;
// `POST /audio/transcriptions` (API reference, checked on 2026-11-13) returns `text` and `usage` in
// tokens or seconds, depending on the model.
const transcriptionBody = z.object({ text: z.string() });
const transcriptionUsage = z.object({ usage: z.object({ type: z.literal("tokens"), input_tokens: z.number(), output_tokens: z.number() }) });
// Realtime voices checked on 2026-11-12 in the Realtime conversations guide at
// developers.openai.com. It recommends marin and cedar for quality without describing each voice's
// style.
const VOICES = [
  { id: "marin", recommended: true },
  { id: "cedar", recommended: true },
  { id: "alloy" },
  { id: "ash" },
  { id: "ballad" },
  { id: "coral" },
  { id: "echo" },
  { id: "sage" },
  { id: "shimmer" },
  { id: "verse" },
] as const;
const AUDIO_FORMAT = { type: "audio/pcmu" };
// G.711 μ-law a 8 kHz: um byte por amostra, 8 bytes por ms.
const PCMU_BYTES_PER_MS = 8;
// O que chega em `sendAudio`: PCM16 mono a 8 kHz, dois bytes por amostra, 16 bytes por ms.
const PCM16_BYTES_PER_MS = 16;

const responseDoneUsage = z
  .object({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
    input_token_details: z
      .object({
        text_tokens: z.number().optional(),
        audio_tokens: z.number().optional(),
        cached_tokens: z.number().optional(),
        cached_tokens_details: z.object({ text_tokens: z.number().optional(), audio_tokens: z.number().optional() }).nullish(),
      })
      .nullish(),
    output_token_details: z.object({ text_tokens: z.number().optional(), audio_tokens: z.number().optional() }).nullish(),
  })
  .nullish();

// Treat invalid `usage` as absent. Return the text and estimate usage.
const transcriptionEventUsage = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("tokens"), input_tokens: z.number(), output_tokens: z.number() }),
    z.object({ type: z.literal("duration"), seconds: z.number() }),
  ])
  .nullish()
  .catch(undefined);

const serverEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.updated") }),
  z.object({ type: z.literal("response.created") }),
  z.object({ type: z.literal("response.output_audio.delta"), item_id: z.string().optional(), delta: z.string() }),
  z.object({ type: z.literal("response.output_audio_transcript.done"), transcript: z.string() }),
  // With `mode: "text"` (agent test, slice 7b), the agent's speech arrives as text.
  z.object({ type: z.literal("response.output_text.done"), text: z.string() }),
  // The transcription `usage` is billed at the transcription model's rates and comes in tokens or
  // seconds (server event reference, checked on 2026-11-27). Realtime rates do not apply.
  z.object({
    type: z.literal("conversation.item.input_audio_transcription.completed"),
    item_id: z.string().optional(),
    transcript: z.string(),
    usage: transcriptionEventUsage,
  }),
  z.object({ type: z.literal("conversation.item.input_audio_transcription.delta"), item_id: z.string().optional(), delta: z.string() }),
  z.object({ type: z.literal("input_audio_buffer.committed"), item_id: z.string() }),
  z.object({
    type: z.literal("response.function_call_arguments.done"),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string(),
  }),
  z.object({ type: z.literal("input_audio_buffer.speech_started") }),
  z.object({ type: z.literal("input_audio_buffer.speech_stopped") }),
  z.object({
    type: z.literal("response.done"),
    response: z.object({
      usage: responseDoneUsage,
      // Items produced by the response. A `function_call` means the model requested a tool and an
      // agent-test turn is still open.
      output: z.array(z.object({ type: z.string() })).nullish(),
    }),
  }),
  z.object({ type: z.literal("error"), error: z.object({ message: z.string() }) }),
]);

const modelResource = z.object({ id: z.string(), object: z.literal("model") });
// A 429 can indicate exhausted credit or a spend cap rather than a temporary rate limit. These
// codes and `insufficient_quota` identify cases where retrying does not help.
const BILLING_CODES = new Set([
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "insufficient_quota",
]);
const providerError = z.object({ error: z.object({ code: z.string().nullish(), type: z.string().nullish() }) });
const isBillingError = (body: unknown): boolean => {
  const error = providerError.safeParse(body).data?.error;
  return BILLING_CODES.has(error?.code ?? "") || BILLING_CODES.has(error?.type ?? "");
};
const isRegionError = (body: unknown): boolean => providerError.safeParse(body).data?.error.code === "unsupported_country_region_territory";
const chatUsage = z.object({
  usage: z.object({
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().optional() }).nullish(),
  }),
});
/** Usage for `/chat/completions`. Subtract cached input from total input to avoid charging it twice. */
const chatUsageOf = (body: unknown): Usage => {
  const usage = chatUsage.safeParse(body).data?.usage;
  if (!usage) return {};
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return { inputTokens: usage.prompt_tokens - cached, cachedInputTokens: cached, outputTokens: usage.completion_tokens };
};

const classifyError = (status: number, body: unknown): KeyCheckResult | undefined => {
  if (status === 429 && isBillingError(body)) return "no_credit";
  if (status === 403 && isRegionError(body)) return "region_unavailable";
  return undefined;
};

function parseArguments(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    // Return the raw text so the tool's validation can reject it and the model gets an error it can
    // correct.
    return json;
  }
}

type RealtimeUsage = NonNullable<z.infer<typeof responseDoneUsage>>;

/**
 * Response usage broken down at OpenAI's rates. If details are absent in the old format, use full
 * audio rates to avoid understating costs.
 */
export function usageOf(usage: RealtimeUsage): Usage {
  const input = usage.input_token_details;
  const output = usage.output_token_details;
  if (!input || !output) return { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0 };
  const cachedText = input.cached_tokens_details?.text_tokens ?? 0;
  const cachedAudio = input.cached_tokens_details?.audio_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (input.audio_tokens ?? 0) - cachedAudio),
    textInputTokens: Math.max(0, (input.text_tokens ?? 0) - cachedText),
    cachedInputTokens: input.cached_tokens ?? cachedText + cachedAudio,
    outputTokens: output.audio_tokens ?? 0,
    textOutputTokens: output.text_tokens ?? 0,
  };
}

const transcription: RecordingTranscriber = {
  model: TRANSCRIBE_MODEL,
  pricing: TRANSCRIBE_PRICING,
  maxAudioBytes: TRANSCRIBE_MAX_BYTES,
  transcribe(apiKey, input, options = {}) {
    // Copy into a dedicated buffer because `Blob` does not accept a generic `Uint8Array` view.
    const audio = new Uint8Array(input.audio.byteLength);
    audio.set(input.audio);
    const form = new FormData();
    form.set("model", TRANSCRIBE_MODEL);
    form.set("language", input.language.split("-")[0] ?? input.language);
    form.set("response_format", "json");
    form.set("file", new Blob([audio], { type: "audio/wav" }), "gravacao.wav");
    return transcribeOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/audio/transcriptions`,
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        model: TRANSCRIBE_MODEL,
        pricing: TRANSCRIBE_PRICING,
        read: (body) => transcriptionBody.safeParse(body).data?.text.trim() ?? null,
        usage: (body) => {
          const usage = transcriptionUsage.safeParse(body).data?.usage;
          return usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : { seconds: input.seconds };
        },
        classify: classifyError,
      },
      options,
    );
  },
};

const engine: VoiceEngine = {
  id: "openai-realtime",
  label: "OpenAI Realtime",
  provider: "openai",
  // OpenAI documents data residency by project and region, including the US, Europe, UK, and Japan.
  // This installation uses the standard API without choosing a regional project, so processing
  // location depends on the operator's account. Source:
  // developers.openai.com/api/docs/guides/your-data (consulted 12/11/2026).
  processingLocation: { kind: "undeclared" },
  // O marco de fim da vez que `callerTurnEnded` emite (veja acima).
  callerTurnSource: "vad",
  voices: VOICES,
  defaultVoice: DEFAULT_VOICE,
  // Agent tests use the same session with text input (`conversation.item.create` with `input_text`)
  // and text-only output (`output_modalities: ["text"]`), charged at text rates. See slice 7b,
  // section 5.3 of docs/specs/2026-11-21-testes-do-agente.md.
  textMode: true,
  pricing: {
    // gpt-realtime-2.1 per million tokens: audio US$32 input and US$64 output, text US$4 input and
    // US$24 output, and US$0.40 cached input. Every response counts the full conversation again as
    // input and most of it comes from cache. Charging everything as new audio produced a total six
    // times the invoice.
    centsPerMillionInputTokens: 3200,
    centsPerMillionOutputTokens: 6400,
    centsPerMillionTextInputTokens: 400,
    centsPerMillionCachedInputTokens: 40,
    centsPerMillionTextOutputTokens: 2400,
    checkedOn: "2026-11-12",
    source: "https://developers.openai.com/api/docs/pricing",
  },

  async connect(config, apiKey, options = {}) {
    const emitter = new SessionEmitter();
    const textMode = config.mode === "text";
    let configured = false;
    let responseActive = false;
    const queuedResponses: object[] = [];
    // Guidance waiting for the current response to end, in arrival order.
    const queuedGuidance: string[] = [];
    let closed = false;
    // Caller speech items that are closed and awaiting a response, and items already answered.
    // Transcription runs in parallel with the response (see `input_audio_transcription` in the
    // reference), so a fragment can arrive late. Text for an already answered item does not mean
    // the caller is speaking now.
    const unansweredItems = new Set<string>();
    const answeredItems = new Set<string>();
    // The server detected the end of the caller's speech. A closed item is waiting for its
    // response, or the response is already in progress.
    const answering = (): boolean => responseActive || unansweredItems.size > 0;
    // Agent speech by item, in order. Tracks the start offset in milliseconds within emitted audio
    // for this session and the emitted duration. This lets the session remove anything the bridge
    // did not play from model history.
    const spokenItems: { itemId: string; startMs: number; emittedMs: number }[] = [];
    let emittedMs = 0;
    // Caller audio sent to the provider and duration assigned to each closed item. When
    // transcription omits `usage`, estimate it from audio length. Each item takes all audio since
    // the prior item, including silence, so the estimate runs high.
    let sentMs = 0;
    let committedMs = 0;
    const committedItems = new Map<string, number>();

    let sessionReady: () => void = () => undefined;
    let sessionFailed: (error: Error) => void = () => undefined;
    const ready = new Promise<void>((resolve, reject) => {
      sessionReady = resolve;
      sessionFailed = reject;
    });

    // The API rejects `response.create` during another live response, so wait in the queue.
    /**
     * Provider-billed usage for transcribing one item (0.50.0 cold review, item 3.4). Without
     * `usage`, use the item's audio seconds at the per-minute rate and mark the row estimated.
     * Without a usable item, count all audio not yet assigned to a transcript.
     */
    const transcriptionLine = (usage: z.infer<typeof transcriptionEventUsage>, itemId: string | undefined): SideUsageLine => {
      const known = itemId === undefined ? undefined : committedItems.get(itemId);
      let ms = known ?? 0;
      if (known !== undefined && itemId !== undefined) committedItems.delete(itemId);
      else {
        for (const each of committedItems.values()) ms += each;
        ms += sentMs - committedMs;
        committedItems.clear();
        committedMs = sentMs;
      }
      const line = { model: TRANSCRIBE_MODEL, pricing: TRANSCRIBE_PRICING };
      if (usage?.type === "tokens") return { ...line, usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens }, estimated: false };
      if (usage?.type === "duration") return { ...line, usage: { seconds: usage.seconds }, estimated: false };
      return { ...line, usage: { seconds: ms / 1000 }, estimated: true };
    };

    const requestResponse = (response: object): void => {
      if (responseActive) {
        queuedResponses.push(response);
        return;
      }
      responseActive = true;
      socket.send({ type: "response.create", response });
    };

    // The system item adds context for the next response without requesting a response itself.
    const sendGuidance = (): void => {
      if (closed) {
        queuedGuidance.length = 0;
        return;
      }
      for (let text = queuedGuidance.shift(); text !== undefined; text = queuedGuidance.shift()) {
        socket.send({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text }] } });
      }
    };

    const onMessage = (raw: unknown): void => {
      const parsed = serverEvent.safeParse(raw);
      if (!parsed.success) return;
      const event = parsed.data;
      switch (event.type) {
        case "session.updated":
          configured = true;
          sessionReady();
          break;
        case "response.created":
          responseActive = true;
          for (const id of unansweredItems) answeredItems.add(id);
          unansweredItems.clear();
          break;
        case "input_audio_buffer.committed":
          unansweredItems.add(event.item_id);
          committedItems.set(event.item_id, sentMs - committedMs);
          committedMs = sentMs;
          break;
        case "response.output_audio.delta": {
          const ulaw = Buffer.from(event.delta, "base64");
          const ms = ulaw.length / PCMU_BYTES_PER_MS;
          if (event.item_id !== undefined) {
            const last = spokenItems.at(-1);
            if (last?.itemId === event.item_id) last.emittedMs += ms;
            else spokenItems.push({ itemId: event.item_id, startMs: emittedMs, emittedMs: ms });
          }
          emittedMs += ms;
          emitter.emit("audio", ulawToPcm16(ulaw));
          break;
        }
        case "response.output_audio_transcript.done":
          if (event.transcript) emitter.emit("transcript", { speaker: "agent", text: event.transcript });
          break;
        case "response.output_text.done":
          if (event.text) emitter.emit("transcript", { speaker: "agent", text: event.text });
          break;
        case "conversation.item.input_audio_transcription.completed":
          // An echo of the `prompt` with the agent's vocabulary is not caller speech. Discard its
          // text, but keep the transcription cost in the ledger.
          if (echoesTranscriptionPrompt(event.transcript, config.vocabulary)) {
            emitter.emit("transcriptDiscarded", { reason: "echoed_vocabulary", words: transcriptWords(event.transcript).length });
          } else if (event.transcript.trim()) emitter.emit("transcript", { speaker: "user", text: event.transcript.trim() });
          emitter.emit("sideUsage", transcriptionLine(event.usage, event.item_id));
          break;
        case "conversation.item.input_audio_transcription.delta":
          if (event.delta.trim() && !(event.item_id && answeredItems.has(event.item_id))) emitter.emit("callerActivity", { words: true });
          break;
        case "response.function_call_arguments.done":
          emitter.emit("toolCall", { id: event.call_id, name: event.name, args: parseArguments(event.arguments) });
          break;
        case "input_audio_buffer.speech_started":
          // Emit even without an in-progress response. Generation can finish at the API before the
          // bridge plays the speech. The playback client reports `played`, which sets the cutoff in
          // history.
          emitter.emit("interrupted");
          emitter.emit("callerActivity", { words: false });
          break;
        case "input_audio_buffer.speech_stopped":
          // End of speech from the provider's detector, used as the turn-latency baseline.
          emitter.emit("callerTurnEnded", { source: "vad" });
          break;
        case "response.done": {
          responseActive = false;
          const usage = event.response.usage;
          if (usage) emitter.emit("usage", usageOf(usage));
          // Add guidance before the next queued response so that response can use it as context.
          sendGuidance();
          const next = queuedResponses.shift();
          if (next) requestResponse(next);
          // In text mode, a turn ends when the response ends without a tool request and no other
          // response is queued. Two tools in one response require two responses, and the turn
          // includes both.
          else if (textMode && !(event.response.output ?? []).some((item) => item.type === "function_call")) emitter.emit("turnDone");
          break;
        }
        case "error": {
          const error = new Error(`OpenAI Realtime: ${event.error.message}`);
          // Without this, a rejected `response.create` could leave the speech queue stuck
          // indefinitely.
          responseActive = false;
          // If no response is running, emit waiting guidance before newer guidance can overtake it.
          sendGuidance();
          if (configured) emitter.emit("error", error);
          else sessionFailed(error);
          break;
        }
      }
    };

    const socket = await openProviderSocket({
      url: `${options.baseUrl ?? DEFAULT_BASE_URL}?model=${encodeURIComponent(options.model ?? DEFAULT_MODEL)}`,
      headers: { Authorization: `Bearer ${apiKey}` },
      label: "OpenAI Realtime",
      emitter,
      onMessage,
      onClosed: (detail) => sessionFailed(new Error(`OpenAI Realtime: the connection closed before the session was confirmed (${detail})`)),
      timeout: options,
    });

    // The language parameter applies only to transcription. Speech follows the instructions.
    const instructions = `${instructionsWithVocabulary(config.instructions, config.vocabulary)}\n\nSpeak only in ${config.language}.`;
    const tools = config.tools.map((tool) => ({ type: "function", ...tool }));
    const prompt = transcriptionPromptOf(config.vocabulary);
    socket.send({
      type: "session.update",
      // Text mode has no audio format, voice, transcription, or speech detection. It uses the same
      // instructions and tools as a call.
      session: textMode
        ? { type: "realtime", instructions, output_modalities: ["text"], tools }
        : {
            type: "realtime",
            instructions,
            output_modalities: ["audio"],
            audio: {
              input: {
                format: AUDIO_FORMAT,
                // Omit `prompt` when there are no terms, keeping the previous setup shape.
                transcription: {
                  model: TRANSCRIBE_MODEL,
                  language: config.language.split("-")[0],
                  ...(prompt !== undefined && { prompt }),
                },
                // Keep the previous session setup for a `normal` or missing environment setting.
                ...(config.listeningEnvironment === "noisy"
                  ? NOISY_INPUT
                  : { turn_detection: { type: "server_vad", create_response: true, interrupt_response: true } }),
              },
              output: { format: AUDIO_FORMAT, voice: config.voiceId ?? DEFAULT_VOICE },
            },
            tools,
          },
    });
    await awaitSessionReady(ready, socket, { label: "OpenAI Realtime", emitter, timeout: options });

    const session: VoiceSession = {
      on: (event, handler) => emitter.on(event, handler),
      sendAudio(pcm16_8k) {
        sentMs += pcm16_8k.length / PCM16_BYTES_PER_MS;
        socket.send({ type: "input_audio_buffer.append", audio: pcm16ToUlaw(pcm16_8k).toString("base64") });
      },
      sendToolResult(id, result) {
        socket.send({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: id, output: JSON.stringify(result ?? null) },
        });
        requestResponse({});
      },
      sendUserText(text) {
        if (closed) return;
        socket.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
        requestResponse({});
      },
      say(text) {
        requestResponse({
          instructions: `Say exactly the following to the caller, in ${config.language}, without adding anything: "${text}"`,
        });
      },
      closeCallerTurn() {
        // When the server already detected the end of speech, it is still processing the closed
        // item or responding. A `commit` on an empty buffer causes `error` and would drain the
        // speech queue during the response. A queued `response.create` would make the agent speak
        // twice. Return `false` because no action was taken. The response is unforced and counts
        // toward measured turn latency.
        if (answering()) return false;
        // Close the caller's speech as an item and request a response because the server has not
        // detected its end.
        socket.send({ type: "input_audio_buffer.commit" });
        requestResponse({});
        return true;
      },
      answering,
      played(ms) {
        if (closed) return;
        // The first item not fully played is where speech was interrupted. Earlier items have
        // already played.
        const cut = spokenItems.find((item) => ms < item.startMs + item.emittedMs);
        if (!cut) return;
        const audioEndMs = Math.floor(Math.min(Math.max(ms - cut.startMs, 0), cut.emittedMs));
        socket.send({ type: "conversation.item.truncate", item_id: cut.itemId, content_index: 0, audio_end_ms: audioEndMs });
        // The bridge discarded the balance. Set emitted length to the played length and remove
        // items already accounted for.
        emittedMs = ms;
        spokenItems.length = 0;
      },
      guide(text) {
        if (closed) return;
        queuedGuidance.push(text);
        if (!responseActive) sendGuidance();
      },
      close() {
        closed = true;
        queuedGuidance.length = 0;
        return socket.close();
      },
    };
    emitter.on("closed", () => {
      closed = true;
      queuedGuidance.length = 0;
    });

    if (config.greeting) session.say(config.greeting);
    return session;
  },

  analyzes: true,

  classifyTarget: true,

  classifyPricing: (model) => OUTCOME_PRICING_BY_MODEL.get(model),

  async classifyOutcome(apiKey, input, options: ClassifyOptions = {}) {
    const analyze = input.analyze === true;
    // Use the operator's configured model in the request, body, and pricing, or the usual default
    // when absent. Without a custom endpoint, this engine's own provider bills the request. An
    // unlisted model would be billed with no measurable cost, so fall back to the listed model to
    // keep measurement. With a custom endpoint the other provider bills it, and the operator's
    // requested model is used.
    const asked = options.model ?? OUTCOME_MODEL;
    const model = options.baseUrl === undefined && !OUTCOME_PRICING_BY_MODEL.has(asked) ? OUTCOME_MODEL : asked;
    const pricing =
      options.baseUrl !== undefined
        ? options.model === undefined
          ? OUTCOME_PRICING
          : OUTCOME_PRICING_UNKNOWN
        : (OUTCOME_PRICING_BY_MODEL.get(model) ?? OUTCOME_PRICING);
    return classifyOutcomeOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/chat/completions`,
        headers: { Authorization: `Bearer ${apiKey}` },
        model,
        pricing,
        // Without `analyze`, send the outcome-only request so users who want only the outcome do
        // not pay for analysis.
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: analyze ? analysisPrompt(input) : outcomePrompt(input) }],
          response_format: analyze
            ? { type: "json_schema", json_schema: { name: "analise", strict: true, schema: ANALYSIS_SCHEMA } }
            : { type: "json_schema", json_schema: { name: "desfecho", strict: true, schema: OUTCOME_GUESS_SCHEMA } },
        }),
        read: (body) => readClassifyText((body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content, analyze),
        usage: chatUsageOf,
        classify: classifyError,
      },
      classifyOptionsFor(options, analyze),
    );
  },

  transcription,

  checkKey(apiKey, options = {}) {
    const model = options.model ?? DEFAULT_MODEL;
    return checkKeyOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/models/${encodeURIComponent(model)}`,
        headers: { Authorization: `Bearer ${apiKey}` },
        model,
        accepted: modelResource,
        classify: classifyError,
      },
      options,
    );
  },
};

export default engine;
