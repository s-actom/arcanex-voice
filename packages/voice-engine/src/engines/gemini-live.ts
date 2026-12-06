/**
 * Gemini Live (Google) engine over WebSocket.
 *
 * Official documentation consulted on 2026-11-10 (ai.google.dev redirects to aistudio.google.com):
 * - https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket (URL, setup, realtimeInput,
 *   toolCall and toolResponse)
 * - https://ai.google.dev/api/live (setup, setupComplete, serverContent, usageMetadata)
 * - https://ai.google.dev/api/generate-content (speechConfig, FunctionDeclaration, FunctionResponse, Blob)
 * - https://ai.google.dev/gemini-api/docs/live-api/capabilities (16 kHz audio input, 24 kHz output,
 *   interruption, transcription)
 * - https://ai.google.dev/gemini-api/docs/live-api/tools (blocking function calls)
 * - https://ai.google.dev/gemini-api/docs/speech-generation (voice list)
 * - https://ai.google.dev/gemini-api/docs/pricing (pricing)
 *
 * Agent vocabulary, consulted on 2026-11-13 (ai.google.dev/api/live redirects to
 * aistudio.google.com/api-reference/live). `AudioTranscriptionConfig.customVocabulary[]` is
 * "A list of custom vocabulary phrases to bias the speech recognition model toward recognizing
 * specific terms". It applies to side transcription, and the reference gives no format, count,
 * or length limit. The voice model has no vocabulary field in `setup`, so the terms also go in the
 * system instruction (`instructionsWithVocabulary`).
 *
 * Key checks (`checkKey`), consulted on 2026-11-12 (ai.google.dev redirects to aistudio.google.com):
 * - https://ai.google.dev/api/models: `GET /v1beta/models/{model}` reads model metadata without generation.
 * - https://ai.google.dev/gemini-api/docs/api-key: use the `x-goog-api-key` header.
 * - https://ai.google.dev/gemini-api/docs/api-errors: 401 invalid key, 402 prepaid credit exhausted,
 *   403 permission denied or blocked key, 404 model missing, 429 rate limit, 5xx Google-side errors.
 * The model page does not say whether metadata reads are billable and pricing pages do not list them.
 *
 * Initial verification made no authenticated live calls. The following were unconfirmed then:
 * - Invalid-key status from the models API. Documentation says 401. The old API returned 400 with
 *   `API_KEY_INVALID`. Both count as key refusal.
 * - Whether a model read checks credit. Accepted does not prove available credit. On 2026-11-16,
 *   an installation with no prepaid credit saw the metadata read succeed and the Live API close the
 *   socket before `setupComplete` with code 1011 and the reason "Your prepayment credits are depleted…".
 *   `onClosed` passes that reason to `connect`.
 * - `responseModalities` and `speechConfig` are in `setup.generationConfig` under the API reference,
 *   while the WebSocket guide example puts `responseModalities` directly inside `setup`.
 * - The reference lists `inputAudioTranscription.languageCodes` but guides show only `{}`.
 * - The reference lists `inputAudioTranscription.customVocabulary`, but no guide shows it. Its
 *   acceptance and recognition effect had not been measured.
 * - Whether `usageMetadata` accrues per turn or per session. This code treats it as an increment.
 *
 * Speech activity and forced turn closure (`callerActivity`, `closeCallerTurn`), consulted on
 * 2026-11-14 at https://aistudio.google.com/api-reference/live: `serverContent.interimInputTranscription`,
 * `serverContent.inputTranscription`, and `realtimeInput.audioStreamEnd`. `audioStreamEnd` requires
 * automatic speech detection, which is enabled here, and the stream reopens when audio resumes.
 * No live verification established whether Gemini sends interim transcription without a request,
 * how often it does, or whether `audioStreamEnd` prompts a response instead of simply flushing
 * audio. The code omits `voiceActivity` because the reference does not say it denotes speech start.
 *
 * Noisy mode (`listeningEnvironment: "noisy"`), checked on 2026-11-14 in the v1beta reference
 * (https://aistudio.google.com/api-reference/live, `setup.realtimeInputConfig`):
 * - `automaticActivityDetection.startOfSpeechSensitivity`: `START_SENSITIVITY_HIGH` (default) or `_LOW`.
 * - `automaticActivityDetection.endOfSpeechSensitivity`: `END_SENSITIVITY_HIGH` (default) or `_LOW`.
 * - `automaticActivityDetection.prefixPaddingMs` (int32).
 * - `activityHandling`: `START_OF_ACTIVITY_INTERRUPTS` (default) or `NO_INTERRUPTION`. Keep the
 *   default so genuine speech can still interrupt.
 * The effect on live noisy calls was unverified, pending the slice 5 bench.
 *
 * Session resumption (`resumed`), consulted on 2026-11-21:
 * - https://ai.google.dev/gemini-api/docs/live-api/session-management redirects to
 *   aistudio.google.com/docs/live-api/session-management. "The lifetime of a connection is limited
 *   as well, to around 10 minutes". An audio-only session without compression stops at 15 minutes.
 *   `contextWindowCompression.slidingWindow` removes that limit. `goAway` carries `timeLeft` before
 *   closure. `sessionResumptionUpdate.newHandle` goes in the new connection's
 *   `setup.sessionResumption.handle` and is valid for 2 hours.
 * - https://aistudio.google.com/api-reference/live: `newHandle` is "Empty if `resumable`=false".
 *   `SlidingWindow.targetTokens` defaults to half of `triggerTokens`. Keep both defaults.
 * At `goAway`, or after a drop with a saved handle, open a connection with the last resumable
 * handle without emitting `closed`. The current connection can keep playing agent speech until
 * the replacement confirms. Queue outgoing caller audio and tool results for the replacement and
 * keep at most 2 s of the most recent audio. There is one attempt per connection. On failure, emit
 * `error` and `closed` as before. Do not speak an extra announcement.
 * Live checks did not verify actual connection duration, whether replacement is audible, whether
 * the handle covers in-flight tools (the documentation does not say when `resumable` is false),
 * or whether new connection `usageMetadata` restarts. This code sums it as increments.
 *
 * Caller turn end (`callerTurnEnded`) for turn latency: with automatic speech detection, the
 * server sends no end-of-speech notice (based on code and the reference above). Emit a measurement
 * point for each `inputTranscription` before the first response audio, and use the latest point.
 * With `source: "transcript"`, transcription arrives after actual speech end and understates the
 * wait. Ignore a late transcript fragment arriving while the agent is already speaking.
 * `closeCallerTurn` always returns `true` because it always sends `audioStreamEnd`. There is no
 * way to tell whether it caused the response. Exclude every Gemini turn closed by the guard from
 * measured latency and count it in `guardTurns` without a time value.
 *
 * Tool cancellation (`toolCallCancelled`), consulted on 2026-11-21 at
 * https://aistudio.google.com/api-reference/live (`BidiGenerateContentToolCallCancellation`): the
 * listed `ids` "should not have been executed and should be cancelled". "This message occurs only
 * in cases where the clients interrupt server turns". After an effect, "clients may attempt to
 * undo the tool calls". The engine forwards the `ids`. The executor discards their results and
 * cannot undo effects already sent. Frequency on live calls and reactions to late results were
 * not verified against the server.
 *
 * This engine omits `VoiceSession.guide` in v1. The reference consulted on 2026-11-17
 * (https://aistudio.google.com/api-reference/live) sends `systemInstruction` only in `setup`, says
 * `clientContent` "will interrupt any current model generation", and says "there are no guarantees"
 * when mixing `clientContent` and `realtimeInput`. Via `clientContent`, guidance would interrupt
 * speech. Via `realtimeInput.text`, it would become a new turn. Callers record the unsupported
 * capability when the method is absent (docs/specs/2026-11-17-analistas-ao-vivo.md, section 3.3).
 */
import { z } from "zod";
import { SessionEmitter } from "../emitter";
import { awaitSessionReady, openProviderSocket, type ProviderSocket } from "../provider-socket";
import { resample } from "../resample";
import { instructionsWithVocabulary } from "../vocabulary";
import { checkKeyOverHttp } from "../key-check";
import { ANALYSIS_SCHEMA_GOOGLE, analysisPrompt } from "../analysis";
import { classifyOptionsFor, classifyOutcomeOverHttp, readClassifyText, transcribeOverHttp } from "../outcome-over-http";
import { OUTCOME_GUESS_SCHEMA_GOOGLE, outcomePrompt } from "../outcome";
import type { ClassifyOptions, EnginePricing, RecordingTranscriber, Usage, VoiceEngine, VoiceSession, VoiceSessionConfig } from "../types";

const DEFAULT_BASE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
/**
 * Starting settings for a noisy environment (the slice 5 bench may change them). Lower start
 * sensitivity reduces false starts that cause false interruptions, with 300 ms of speech before
 * confirmation. Sensitive end detection avoids waiting for background noise to stop. Omit
 * `activityHandling` to use the default where actual speech interrupts the agent.
 */
const NOISY_REALTIME_INPUT = {
  automaticActivityDetection: {
    startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
    endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
    prefixPaddingMs: 300,
  },
} as const;
const DEFAULT_API_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_MODEL = "gemini-3.8-live";
const DEFAULT_VOICE = "Sulafat";
// Text model for outcome classification and recorded transcription, chosen as the least expensive
// stable text model. The pricing and model pages checked on 2026-11-13 list `gemini-3.5-flash-lite`
// but not `gemini-3.5-flash`. Change the model and the prices below together in a release.
const TEXT_MODEL = "gemini-3.5-flash-lite";
// gemini-3.5-flash-lite per million tokens: US$0.30 input and US$2.50 output, with reasoning
// included in output. The input row says "text / image / video / audio" (checked on 2026-11-13), so
// recorded audio costs the same as text. Implicit caching can cost less. Counting all input as new
// overestimates.
const TEXT_PRICING: EnginePricing = {
  centsPerMillionInputTokens: 30,
  centsPerMillionOutputTokens: 250,
  checkedOn: "2026-11-13",
  source: "https://ai.google.dev/gemini-api/docs/pricing",
};
// The audio page (aistudio.google.com/docs/audio, checked on 2026-11-13) says "Maximum request size
// is 20 MB total (including prompts and all files)". The upload methods page says 100 MB for inline
// data. Use the lower limit. Audio is Base64 at 4/3 the size. Allow headroom for the request,
// roughly 15 minutes on one side at 8 kHz.
const TRANSCRIBE_MAX_BYTES = Math.floor(((20_000_000 - 100_000) * 3) / 4);
/** Transcribe only. Summaries and outcomes belong to other components. */
const TRANSCRIBE_PROMPT =
  "Transcribe the audio word for word in the language spoken. Do not summarize, comment, translate or label speakers. Return empty text if there is no speech.";
const generateText = z.object({ candidates: z.array(z.object({ content: z.object({ parts: z.array(z.object({ text: z.string().optional() })) }) })).min(1) });
const generateUsage = z.object({
  usageMetadata: z.object({ promptTokenCount: z.number(), candidatesTokenCount: z.number().optional(), thoughtsTokenCount: z.number().optional() }),
});
/** Usage for `:generateContent`. Reasoning is reported separately and billed as output. */
const generateUsageOf = (body: unknown): Usage => {
  const usage = generateUsage.safeParse(body).data?.usageMetadata;
  if (!usage) return {};
  return { inputTokens: usage.promptTokenCount, outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0) };
};
// The 30 built-in voices and their official descriptors. Verified on 2026-11-12 against the
// synthesis page (aistudio.google.com/docs/speech-generation). The Live API page does not list its
// voices.
const VOICES = [
  { id: "Zephyr", style: "Bright" },
  { id: "Puck", style: "Upbeat" },
  { id: "Charon", style: "Informative" },
  { id: "Kore", style: "Firm" },
  { id: "Fenrir", style: "Excitable" },
  { id: "Leda", style: "Youthful" },
  { id: "Orus", style: "Firm" },
  { id: "Aoede", style: "Breezy" },
  { id: "Callirrhoe", style: "Easy-going" },
  { id: "Autonoe", style: "Bright" },
  { id: "Enceladus", style: "Breathy" },
  { id: "Iapetus", style: "Clear" },
  { id: "Umbriel", style: "Easy-going" },
  { id: "Algieba", style: "Smooth" },
  { id: "Despina", style: "Smooth" },
  { id: "Erinome", style: "Clear" },
  { id: "Algenib", style: "Gravelly" },
  { id: "Rasalgethi", style: "Informative" },
  { id: "Laomedeia", style: "Upbeat" },
  { id: "Achernar", style: "Soft" },
  { id: "Alnilam", style: "Firm" },
  { id: "Schedar", style: "Even" },
  { id: "Gacrux", style: "Mature" },
  { id: "Pulcherrima", style: "Forward" },
  { id: "Achird", style: "Friendly" },
  { id: "Zubenelgenubi", style: "Casual" },
  { id: "Vindemiatrix", style: "Gentle" },
  { id: "Sadachbia", style: "Lively" },
  { id: "Sadaltager", style: "Knowledgeable" },
  { id: "Sulafat", style: "Warm" },
] as const;
const BRIDGE_HZ = 8000;
const INPUT_HZ = 16000;
const DEFAULT_OUTPUT_HZ = 24000;
/**
 * Keep up to 2 s of the latest caller audio during connection replacement (8 kHz PCM16, 16 bytes
 * per ms). A longer replacement drops the beginning of the speech and keeps the end.
 */
const HELD_AUDIO_MAX_BYTES = 2000 * 16;

const transcription = z.object({ text: z.string().optional() });
const serverMessage = z.object({
  setupComplete: z.object({}).optional(),
  serverContent: z
    .object({
      modelTurn: z
        .object({
          parts: z.array(
            z.object({ inlineData: z.object({ data: z.string(), mimeType: z.string().optional() }).optional() }),
          ),
        })
        .optional(),
      turnComplete: z.boolean().optional(),
      interrupted: z.boolean().optional(),
      inputTranscription: transcription.optional(),
      interimInputTranscription: transcription.optional(),
      outputTranscription: transcription.optional(),
    })
    .optional(),
  toolCall: z
    .object({ functionCalls: z.array(z.object({ id: z.string().optional(), name: z.string(), args: z.unknown() })) })
    .optional(),
  toolCallCancellation: z.object({ ids: z.array(z.string()) }).optional(),
  usageMetadata: z
    .object({ promptTokenCount: z.number().optional(), responseTokenCount: z.number().optional() })
    .optional(),
  sessionResumptionUpdate: z.object({ newHandle: z.string().optional(), resumable: z.boolean().optional() }).optional(),
  // Ignore `timeLeft`. Start replacing the connection while the current one is still open.
  goAway: z.object({ timeLeft: z.string().optional() }).optional(),
});
type ServerMessage = z.infer<typeof serverMessage>;

// The requested model resource returns its own name. The old API returned 400 for a rejected key
// and included `API_KEY_INVALID` in the details.
const modelResource = z.object({ name: z.string().startsWith("models/") });
const errorDetails = z.object({ error: z.object({ details: z.array(z.unknown()) }) });
const invalidKeyDetail = z.object({ reason: z.literal("API_KEY_INVALID") });
const saysInvalidKey = (body: unknown): boolean =>
  errorDetails.safeParse(body).data?.error.details.some((detail) => invalidKeyDetail.safeParse(detail).success) ?? false;

function literalSpeech(text: string, language: string): string {
  return `Say exactly the following to the caller, in ${language}, without adding anything: "${text}"`;
}

const recordingTranscriber: RecordingTranscriber = {
  model: TEXT_MODEL,
  pricing: TEXT_PRICING,
  maxAudioBytes: TRANSCRIBE_MAX_BYTES,
  transcribe(apiKey, input, options = {}) {
    return transcribeOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/models/${encodeURIComponent(TEXT_MODEL)}:generateContent`,
        // Use the header because proxies often log request URLs.
        headers: { "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ inlineData: { mimeType: "audio/wav", data: Buffer.from(input.audio).toString("base64") } }, { text: TRANSCRIBE_PROMPT }] }],
          generationConfig: { temperature: 0 },
        }),
        model: TEXT_MODEL,
        pricing: TEXT_PRICING,
        read: (body) => {
          const parsed = generateText.safeParse(body);
          return parsed.success ? (parsed.data.candidates[0]?.content.parts ?? []).map((part) => part.text ?? "").join("").trim() : null;
        },
        usage: generateUsageOf,
        classify: (status, body) => (status === 400 && saysInvalidKey(body) ? "rejected" : undefined),
      },
      options,
    );
  },
};

/** One provider connection. A voice session can use several because of resumption. */
interface Connection {
  events: SessionEmitter;
  socket: ProviderSocket | undefined;
  /** Retired connection. Only its usage still counts for this session. */
  retired: boolean;
  /** A resumption attempt has already started from this connection. */
  resumeTried: boolean;
  /** This connection's socket has closed. */
  closed: boolean;
  /** Last connection `error`, explaining the close event that follows. */
  error?: Error;
}

/**
 * Opens the session. Always send `sessionResumption`, empty on the first connection and with a
 * handle when resuming. Enable context compression, without which an audio session ends after 15
 * min.
 */
function setupMessage(config: VoiceSessionConfig, model: string | undefined, resumeHandle: string | undefined): object {
  return {
    setup: {
      model: `models/${model ?? DEFAULT_MODEL}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.voiceId ?? DEFAULT_VOICE } } },
      },
      // Native audio models do not accept a language code for speech. The documentation says to
      // restrict language in the system instruction.
      systemInstruction: { parts: [{ text: `${instructionsWithVocabulary(config.instructions, config.vocabulary)}\n\nSpeak only in ${config.language}.` }] },
      ...(config.tools.length > 0 && {
        tools: [
          {
            functionDeclarations: config.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parametersJsonSchema: tool.parameters,
            })),
          },
        ],
      }),
      // Omit the field when there are no terms, keeping the previous setup shape.
      inputAudioTranscription: {
        languageCodes: [config.language],
        ...(config.vocabulary && config.vocabulary.length > 0 && { customVocabulary: [...config.vocabulary] }),
      },
      outputAudioTranscription: {},
      // For `normal` or missing environment settings, omit the field and keep the previous setup
      // shape.
      ...(config.listeningEnvironment === "noisy" && { realtimeInputConfig: NOISY_REALTIME_INPUT }),
      sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
      contextWindowCompression: { slidingWindow: {} },
    },
  };
}

const engine: VoiceEngine = {
  id: "gemini-live",
  label: "Gemini Live (Google)",
  provider: "google",
  // Gemini Developer API does not publish where audio is processed. An official forum request is
  // open (discuss.ai.google.dev/t/…/195090, 02/11/2026), and the guidance when a region is required
  // is to use Vertex AI with a location such as `europe-west1`. Until a location is published,
  // describe it as unknown.
  processingLocation: { kind: "undeclared" },
  // O marco de fim da vez que `callerTurnEnded` emite (veja acima).
  callerTurnSource: "transcript",
  voices: VOICES,
  defaultVoice: DEFAULT_VOICE,
  pricing: {
    // gemini-3.8-live audio rates per million tokens: US$3.00 input and US$12.00 output. Text
    // prompts cost less at US$0.75. Billing everything at the audio rate overestimates slightly.
    centsPerMillionInputTokens: 300,
    centsPerMillionOutputTokens: 1200,
    checkedOn: "2026-11-10",
    source: "https://ai.google.dev/gemini-api/docs/pricing",
  },

  async connect(config, apiKey, options = {}) {
    const emitter = new SessionEmitter();
    const toolNames = new Map<string, string>();
    let anonymousCalls = 0;
    let userText = "";
    let agentText = "";
    // The agent already sent audio for this response. A caller transcript that arrives now is late
    // and cannot mark the end of the caller's turn. Reset on response completion or interruption.
    let agentSpeaking = false;

    // Resumption state (see the file header): last handle the provider marked resumable, current
    // connection, and replacement connection while opening. Only the current and replacement
    // connections can set the handle.
    let handle: string | undefined;
    let current: Connection | undefined;
    let opening: Connection | undefined;
    let swapping = false;
    let closing = false;
    let ended = false;
    // Buffer outgoing messages during replacement and keep only the latest caller audio.
    let held: { message: object; audioBytes: number }[] = [];

    const flush = (speaker: "user" | "agent"): void => {
      const text = (speaker === "user" ? userText : agentText).trim();
      if (speaker === "user") userText = "";
      else agentText = "";
      if (text) emitter.emit("transcript", { speaker, text });
    };

    const fail = (error: Error): void => {
      if (ended) return;
      ended = true;
      emitter.emit("error", error);
      emitter.emit("closed", "socket_closed");
    };

    const onMessage = (conn: Connection, message: ServerMessage): void => {
      const { serverContent, toolCall, toolCallCancellation, usageMetadata, sessionResumptionUpdate, goAway } = message;
      // Count usage from every connection, including retired ones, because the provider billed it.
      if (usageMetadata) {
        emitter.emit("usage", {
          inputTokens: usageMetadata.promptTokenCount ?? 0,
          outputTokens: usageMetadata.responseTokenCount ?? 0,
        });
      }
      if (conn.retired) return;

      if (sessionResumptionUpdate && (swapping ? conn === opening : conn === current || conn === opening)) {
        // `newHandle` is empty when `resumable` is false. Keep the last valid handle.
        if (sessionResumptionUpdate.resumable === true && sessionResumptionUpdate.newHandle) handle = sessionResumptionUpdate.newHandle;
      }

      if (serverContent) {
        // Transcription arrives in fragments. The contract delivers complete speech for each turn.
        if (serverContent.inputTranscription?.text) userText += serverContent.inputTranscription.text;
        // Turn-latency baseline: the latest fragment before the response audio (see the file
        // header).
        if (serverContent.inputTranscription?.text?.trim() && !agentSpeaking) emitter.emit("callerTurnEnded", { source: "transcript" });
        // Interim transcription only signals that the caller is speaking. The final speech text
        // arrives in `inputTranscription`.
        if (serverContent.interimInputTranscription?.text?.trim() || serverContent.inputTranscription?.text?.trim()) {
          emitter.emit("callerActivity", { words: true });
        }
        if (serverContent.modelTurn || serverContent.outputTranscription) flush("user");
        if (serverContent.outputTranscription?.text) agentText += serverContent.outputTranscription.text;
        for (const part of serverContent.modelTurn?.parts ?? []) {
          if (!part.inlineData) continue;
          const rate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType ?? "")?.[1] ?? DEFAULT_OUTPUT_HZ);
          // Shortcut: resample each chunk independently, losing a fraction of a sample at the
          // boundary. If clicks become audible, use a resampler that carries state across chunks.
          agentSpeaking = true;
          emitter.emit("audio", resample(Buffer.from(part.inlineData.data, "base64"), rate, BRIDGE_HZ));
        }
        if (serverContent.interrupted) emitter.emit("interrupted");
        if (serverContent.turnComplete || serverContent.interrupted) {
          agentSpeaking = false;
          flush("user");
          flush("agent");
        }
      }

      if (toolCall) {
        flush("user");
        for (const call of toolCall.functionCalls) {
          const id = call.id ?? `gemini-call-${++anonymousCalls}`;
          toolNames.set(id, call.name);
          emitter.emit("toolCall", { id, name: call.name, args: call.args ?? {} });
        }
      }

      // The model canceled these calls. The executor discards their results.
      if (toolCallCancellation && toolCallCancellation.ids.length > 0) emitter.emit("toolCallCancelled", toolCallCancellation.ids);

      // The provider is about to close this connection. Start replacement immediately and keep the
      // current connection until the new one opens. Without a handle, resumption is impossible and
      // the connection closes when its deadline expires.
      if (goAway && conn === current && !swapping && handle && !conn.resumeTried) void resume(conn);
    };

    /**
     * Connection close. Only the current connection's close affects the session. Other closes are
     * already handled.
     */
    const onConnectionClosed = (conn: Connection, reason: string): void => {
      conn.closed = true;
      if (conn !== current || ended) return;
      if (reason === "client") {
        if (closing) {
          ended = true;
          emitter.emit("closed", "client");
        }
        return;
      }
      // A close during replacement is handled by that process.
      if (swapping) return;
      if (!closing && handle && !conn.resumeTried) {
        void resume(conn);
        return;
      }
      fail(conn.error ?? new Error(`Gemini Live: the connection dropped (${reason})`));
    };

    const open = async (resumeHandle: string | undefined): Promise<Connection> => {
      const events = new SessionEmitter();
      const conn: Connection = { events, socket: undefined, retired: false, resumeTried: false, closed: false };
      opening = conn;
      let setupDone: () => void = () => undefined;
      let setupFailed: (error: Error) => void = () => undefined;
      const ready = new Promise<void>((resolve, reject) => {
        setupDone = resolve;
        setupFailed = reject;
      });
      events.on("error", (error) => {
        conn.error = error;
      });
      events.on("closed", (reason) => onConnectionClosed(conn, reason));
      const socket = await openProviderSocket({
        url: `${options.baseUrl ?? DEFAULT_BASE_URL}?key=${encodeURIComponent(apiKey)}`,
        label: "Gemini Live",
        emitter: events,
        onMessage: (raw) => {
          const parsed = serverMessage.safeParse(raw);
          if (!parsed.success) return;
          if (parsed.data.setupComplete) setupDone();
          onMessage(conn, parsed.data);
        },
        onClosed: (detail) => setupFailed(new Error(`Gemini Live: the connection closed before the session was confirmed (${detail})`)),
        timeout: options,
      });
      conn.socket = socket;
      // The session closed while this connection was opening. Do not send a request.
      if (closing) {
        conn.retired = true;
        await socket.close();
        throw new Error("Gemini Live: the session closed during resumption");
      }
      socket.send(setupMessage(config, options.model, resumeHandle));
      await awaitSessionReady(ready, socket, { label: "Gemini Live", emitter: events, timeout: options });
      return conn;
    };

    /**
     * Replace the connection with a new one using the handle, without emitting `closed`. Attempt
     * once per connection. If replacement fails while the old connection is open (`goAway` allows
     * time), continue through it and flush buffered content there. If it later closes, the session
     * ends as usual. If replacement fails with the old connection already closed, emit `error` and
     * `closed` immediately and discard the buffer.
     */
    const resume = async (old: Connection): Promise<void> => {
      old.resumeTried = true;
      swapping = true;
      let next: Connection;
      try {
        next = await open(handle);
      } catch (cause) {
        swapping = false;
        opening = undefined;
        if (closing) {
          held = [];
          return;
        }
        if (!old.closed && !ended) {
          for (const { message } of held) old.socket?.send(message);
          held = [];
          return;
        }
        held = [];
        fail(new Error(`Gemini Live: the connection was about to close and session resumption failed (${cause instanceof Error ? cause.message : String(cause)})`));
        old.retired = true;
        void old.socket?.close();
        return;
      }
      opening = undefined;
      if (closing || ended) {
        next.retired = true;
        await next.socket?.close();
        return;
      }
      old.retired = true;
      current = next;
      swapping = false;
      void old.socket?.close();
      for (const { message } of held) next.socket?.send(message);
      held = [];
      emitter.emit("resumed");
    };

    const send = (message: object, audioBytes = 0): void => {
      if (!swapping) {
        current?.socket?.send(message);
        return;
      }
      held.push({ message, audioBytes });
      let total = held.reduce((sum, item) => sum + item.audioBytes, 0);
      while (total > HELD_AUDIO_MAX_BYTES) {
        const oldest = held.findIndex((item) => item.audioBytes > 0);
        total -= held[oldest]?.audioBytes ?? 0;
        held.splice(oldest, 1);
      }
    };

    current = await open(undefined);
    opening = undefined;

    const session: VoiceSession = {
      on: (event, handler) => emitter.on(event, handler),
      sendAudio(pcm16_8k) {
        send(
          { realtimeInput: { audio: { data: resample(pcm16_8k, BRIDGE_HZ, INPUT_HZ).toString("base64"), mimeType: `audio/pcm;rate=${INPUT_HZ}` } } },
          pcm16_8k.length,
        );
      },
      sendToolResult(id, result) {
        const name = toolNames.get(id);
        if (!name) {
          emitter.emit("error", new Error(`Gemini Live: result for an unknown tool call: ${id}`));
          return;
        }
        toolNames.delete(id);
        // The call blocks until its result, and the model resumes speaking automatically when the
        // result arrives.
        send({ toolResponse: { functionResponses: [{ id, name, response: { result } }] } });
      },
      say(text) {
        send({ realtimeInput: { text: literalSpeech(text, config.language) } });
      },
      closeCallerTurn() {
        // The next caller audio reopens the stream without an extra message.
        send({ realtimeInput: { audioStreamEnd: true } });
        // Report that it acted. We cannot determine whether the server was already about to reply
        // (see the file header).
        return true;
      },
      async close() {
        closing = true;
        held = [];
        const pending = opening;
        await Promise.all([current?.socket?.close(), pending?.socket?.close()]);
      },
    };

    if (config.greeting) session.say(config.greeting);
    return session;
  },

  analyzes: true,

  async classifyOutcome(apiKey, input, options: ClassifyOptions = {}) {
    const analyze = input.analyze === true;
    return classifyOutcomeOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/models/${encodeURIComponent(TEXT_MODEL)}:generateContent`,
        model: TEXT_MODEL,
        pricing: TEXT_PRICING,
        // Use the header because proxies often log request URLs.
        headers: { "x-goog-api-key": apiKey },
        // Without `analyze`, send the outcome-only request so users who want only the outcome do
        // not pay for analysis.
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: analyze ? analysisPrompt(input) : outcomePrompt(input) }] }],
          generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: analyze ? ANALYSIS_SCHEMA_GOOGLE : OUTCOME_GUESS_SCHEMA_GOOGLE },
        }),
        read: (body) => readClassifyText((body as { candidates?: { content?: { parts?: { text?: unknown }[] } }[] }).candidates?.[0]?.content?.parts?.[0]?.text, analyze),
        usage: generateUsageOf,
        classify: (status, body) => (status === 400 && saysInvalidKey(body) ? "rejected" : undefined),
      },
      classifyOptionsFor(options, analyze),
    );
  },

  transcription: recordingTranscriber,

  checkKey(apiKey, options = {}) {
    const model = options.model ?? DEFAULT_MODEL;
    return checkKeyOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/models/${encodeURIComponent(model)}`,
        // Use the header because proxies often log request URLs. The WebSocket uses a different
        // transport.
        headers: { "x-goog-api-key": apiKey },
        model,
        accepted: modelResource,
        classify: (status, body) => (status === 400 && saysInvalidKey(body) ? "rejected" : undefined),
      },
      options,
    );
  },
};

export default engine;
