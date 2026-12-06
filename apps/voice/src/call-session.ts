import {
  analystObjectionsOf,
  CALL_RECORDING_SETTING,
  CALLER_MEMORY_AGENT_SETTING,
  callerMemoryAgentOf,
  callBackInstruction,
  callRecordingOf,
  decryptSecret,
  enqueueTask,
  fitCallerMemory,
  loadCallerMemory,
  recordEvent,
  recordEventWithId,
  recordingPath,
  rememberedBlock,
  spokenLanguageOf,
  type CallerMemory,
  type CallEventKind,
  type CallStatus,
  type Clock,
  type Db,
  type OpenTurn,
  type OrgQuery,
  type SpokenLanguage,
} from "@deskvoice/core";
import {
  autoCommitOrgQuery,
  handoffTargetsOf,
  MAX_AGENT_HANDOFFS_PER_CALL,
  runTool,
  toolCalledArgs,
  TRANSFER_TO_AGENT,
  type HandoffOutcome,
  type HandoffTarget,
  type RecordingStop,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "@deskvoice/tools";
import {
  analystQuestions,
  analystState,
  DECISION_DEADLINE_MS,
  DECISION_MODEL_SETTING,
  EngineTimeoutError,
  MICROCENTS_PER_CENT,
  PipelineOpenError,
  PipelinePieceError,
  loadBrains,
  loadSynthesizers,
  loadTranscribers,
  SIMULATED_PREFIX,
  TranscriberOpenError,
  decisionModelKeySetting,
  decisionModelOf,
  estimateCostCents,
  isPipelineEngine,
  leaks,
  leakShingles,
  pipelineChoice,
  pricePipeline,
  readAnalystDecision,
  readConsent,
  readSpeechDecision,
  speechFilterQuestions,
  speechFilterState,
  synthesizerConsentSetting,
  transcriberConsentSetting,
  transcriberKeySettingOf,
  type AnalystConfig,
  type AnalystTurn,
  type Brain,
  type DecideResult,
  type DecisionModel,
  type EnginePricing,
  type KeyCheckResult,
  type PieceUsageLine,
  type SideUsageLine,
  type PipelineEngine,
  type PipelineChoice,
  type PipelineOpening,
  type PipelinePieceKind,
  type PipelinePieces,
  type SpeechSynthesizer,
  type StreamingTranscriber,
  type StreamingTranscription,
  type Usage,
  type VoiceEngine,
  type VoiceSession,
  type VoiceSessionConfig,
} from "@deskvoice/voice-engine";
import type { ApprovalWaiter } from "./approvals";
import { messageOf, silentLogger, type Logger } from "./log";
import { panelNotice } from "./panel-notice";
import { CALLER_SILENT, createCallerIdleGuard, type CallerIdleGuard } from "./caller-idle";
import { createSilenceGuard, type SilenceGuard } from "./silence-guard";
import {
  composeInstructions,
  enabledToolsFor,
  sessionMcpServers,
  engineKeySetting,
  handoffItems,
  inboundOpening,
  oneLine,
  RECORDING_NOTICE_SETTING,
  recordingNoticeOf,
  sessionConfig,
} from "./session-config";
import { createTurnLatencyMeter } from "./turn-latency";
import { MIN_FREE_BYTES_TO_RECORD, freeBytes, startRecording, type Recording } from "./recording";
import { CALLER_HANGUP, noticeUnansweredTransfer } from "./transfer-notice";
import { failureTone, realSchedule, type CallTransport, type Schedule, type TransferOutcome } from "./transport";

/** Engine audio is mono PCM16 at 8 kHz, or 16 bytes per millisecond of speech. */
const PCM16_8K_BYTES_PER_MS = 16;

/**
 * Pipeline test transcription and voice component IDs. Both are named `simulated` in their
 * respective directories.
 */
const SIMULATED_PIECE = "simulated";

export interface CallSessionDeps {
  db: Db;
  clock: Clock;
  engines: Map<string, VoiceEngine>;
  tools: Map<string, Tool>;
  /** Decrypts the engine key stored in `settings`. */
  secretKey: Buffer;
  approvals: ApprovalWaiter;
  schedule?: Schedule;
  log?: Logger;
  /**
   * Recording directory (`RECORDINGS_DIR`). Calls are recorded only when the directory is set and
   * recording is enabled for the organization.
   */
  recordingsDir?: string;
  /** Minimum available space in the recording directory. Defaults to `MIN_FREE_BYTES_TO_RECORD`. */
  recordingMinFreeBytes?: number;
  /** Installed decision models (`loadDecisionModels`). The speech filter requires them. */
  decisionModels?: Map<string, DecisionModel>;
  /**
   * Installed streaming transcription components (`loadTranscribers`). Without them a call uses no
   * streaming component.
   */
  transcribers?: Map<string, StreamingTranscriber>;
  /**
   * Pipeline components available to an agent with `agents.pipeline` (R5, slice 3b). When not
   * supplied, discover them with `loadBrains`, `loadSynthesizers`, and `loadTranscribers` on the
   * first pipeline call. A null column does not trigger discovery.
   */
  brains?: Map<string, Brain>;
  synthesizers?: Map<string, SpeechSynthesizer>;
  /**
   * Pipeline engine. Tests inject the brain's `fetch` and the fixed-phrase cache. Defaults to the
   * engine in `engines`.
   */
  pipelineEngine?: PipelineEngine;
  /**
   * Simulated transcription and voice (`simulated`) can open only through test configuration, as in
   * the dashboard (`ServerDeps.simulatedPieces`, slice 5b-2). Otherwise an `agents.pipeline`
   * setting written directly with simulated components refuses with `pipeline_piece_test_only`. No
   * environment variable enables this test mode.
   */
  simulatedPieces?: boolean;
}

export interface CallSessionInput {
  organizationId: string;
  callId: string;
  agentId: string;
  transport: CallTransport;
  /**
   * Additional call origin in `call_started`. A browser call includes its channel and caller
   * information.
   */
  started?: Record<string, unknown>;
  /**
   * A simulated call replaces the agent's engine, instructions, and tools with those from the
   * scenario.
   */
  overrides?: { engineId?: string; instructions?: string; tools?: string[] };
  /**
   * This call's streaming transcription component (R12, slice 2). Without one, the call behaves
   * exactly as before. Until the operator can select it (slice 4), only tests use it.
   */
  transcriberId?: string;
}

export interface CallOutcome {
  status: CallStatus;
  endReason: string;
  costCents: number;
}

export interface CallSession {
  organizationId: string;
  callId: string;
  /** Resolves after the call ends and all results have been saved. Never rejects. */
  done: Promise<CallOutcome>;
  /** Ends the call externally when the process shuts down. */
  stop(reason: string): void;
  /**
   * Stops recording at the dashboard user's request, identified by `userId`. `call_ended` means the
   * call is already ending and no further request is possible.
   */
  stopRecording(userId: string, reason: string | null): Promise<RecordingStop | "call_ended">;
}

interface Ending {
  status: CallStatus;
  endReason: string;
  transferTo?: string;
  /** If the caller already hung up, there is no listener to wait for before finishing playback. */
  callerGone?: boolean;
  /** Without an engine to speak, play a failure tone before disconnecting. */
  tone?: boolean;
  /** Events required in the timeline before `call_ended`. */
  events?: Array<[CallEventKind, object]>;
  /** Dashboard notification. */
  notice?: string;
  /**
   * Only on `caller_hangup`, capture the open turn at hang-up before `finish` releases tools and
   * stops the guard. Write `call_ended.openTurn` if present.
   */
  openTurn?: OpenTurn | null;
  /**
   * On `caller_hangup` after the guard asked for repetition, record whether the caller produced
   * speech with words after the last prompt. Write `call_ended.callerSpokeAfterAsk` if present.
   */
  callerSpokeAfterAsk?: boolean;
  /** Asterisk already completed the transfer and owns the channel. `finish` leaves it alone. */
  released?: boolean;
}

interface AgentRow {
  id: string;
  name: string;
  instructions: string;
  greeting: string | null;
  engine: string;
  voice_id: string | null;
  language: string;
  tools: string[];
  max_call_seconds: number;
  cost_ceiling_cents: number;
  transfer_to_e164: string | null;
  vocabulary: string[];
  listening_environment: "normal" | "noisy";
  agent_handoff_targets: string[];
  analyst_id: string | null;
  /** If nobody answered the transfer, return the call to the agent (Vapi · slice 5a). */
  transfer_returns_to_agent: boolean;
  /**
   * Caller idle check (Vapi · slice 9, decision B). When disabled for the segment, no guard is
   * created to prompt or hang up.
   */
  caller_idle_guard: boolean;
  /**
   * Pipeline components (R5, slice 3b), `{ transcriber, brain, model, synthesizer, voiceId }`. Null
   * is the default and keeps using the configured `engine`. Writes begin in slice 5.
   */
  pipeline: unknown;
}

const AGENT_COLUMNS =
  "id, name, instructions, greeting, engine, voice_id, language, tools, max_call_seconds, cost_ceiling_cents, transfer_to_e164, vocabulary, listening_environment, agent_handoff_targets, analyst_id, transfer_returns_to_agent, caller_idle_guard, pipeline";

export const brainKeySetting = (brainId: string): string => `brain.${brainId}.api_key`;
export const brainModelsSetting = (brainId: string): string => `brain.${brainId}.models`;
export const synthesizerKeySetting = (synthesizerId: string): string => `synthesizer.${synthesizerId}.api_key`;

/** Discover pipeline components once per process, on the first call that requests a pipeline. */
let piecesOnDisk: Promise<{ transcribers: Map<string, StreamingTranscriber>; brains: Map<string, Brain>; synthesizers: Map<string, SpeechSynthesizer> }> | undefined;
const readPiecesOnDisk = () =>
  (piecesOnDisk ??= Promise.all([loadTranscribers(), loadBrains(), loadSynthesizers()]).then(([transcribers, brains, synthesizers]) => ({ transcribers, brains, synthesizers })));

/** A call segment is the time a call spent with one agent, including its engine and cost. */
interface Leg {
  agent: AgentRow;
  /**
   * Agent's base instructions before `composeInstructions`, including callback instructions or the
   * simulator script when applicable. Rebuild the return segment from that base so it has just one
   * memory block.
   */
  baseInstructions: string;
  engine: VoiceEngine;
  voice: VoiceSession;
  enabled: Map<string, Tool>;
  guard: SilenceGuard;
  /** Caller idle guard (item 9 in the second Vapi batch). */
  /** Absent when the agent turns off idle checking. */
  idle: CallerIdleGuard | undefined;
  context: ToolContext;
  usage: LegUsage;
  /** Segment cost includes its engine and transcription component, each at its own rate. */
  costCents: number;
  /**
   * This segment's transcription component while opening or open (R12, component ownership by
   * segment). An absent value means no component.
   */
  piece?: LegPiece;
  /**
   * Usage and cost at the component's rate for this segment. If reused after handoff, only later
   * usage belongs to the new segment.
   */
  transcriber: { usage: LegUsage; costCents: number };
  /**
   * Usage and cost for a separate model used by the engine in the same session, at that model's
   * price. An example is caller transcription in OpenAI Realtime (section 3.4 of the independent
   * 0.50.0 review).
   */
  side: { usage: LegUsage; costCents: number };
  /** Latest engine `error` to explain a subsequent `closed`. */
  lastError?: Error;
  /**
   * The segment's agent analyst (R6 slice 3), opened before the engine. Without one, the segment
   * proceeds as usual.
   */
  analyst?: LegAnalyst;
  /** Objections that already produced guidance in this segment. Each can guide the agent only once. */
  guided: Set<string>;
  /**
   * Tools in progress by call ID. When the provider cancels, abort the `signal` and set `cancelled`
   * so their result cannot reach the engine.
   */
  toolsInFlight: Map<string, { name: string; abort: AbortController; cancelled: boolean }>;
}

type LegUsage = Required<Pick<Usage, "seconds" | "inputTokens" | "outputTokens" | "textInputTokens" | "cachedInputTokens" | "textOutputTokens">>;
const emptyUsage = (): LegUsage => ({ seconds: 0, inputTokens: 0, outputTokens: 0, textInputTokens: 0, cachedInputTokens: 0, textOutputTokens: 0 });

/**
 * A segment's transcription component is reused only when the next component and startup settings
 * match, including language and initial terms. Otherwise close it on handoff.
 */
interface LegPiece {
  transcriber: StreamingTranscriber;
  /** Startup settings sent to the component, used to decide whether to reuse it on handoff. */
  config: { language: string; vocabulary: readonly string[] };
  /**
   * Segment that currently owns the component and receives its usage. Changes only when the
   * component is reused on handoff.
   */
  owner: Leg;
  /** The connection after it opens. */
  session?: StreamingTranscription;
  /** Once replaced, shut down, or failed, ignore its events. If it opens late, close it immediately. */
  gone: boolean;
}

/** The component requested by the segment agent, with its resolved key or a key failure. */
type PieceChoice = { transcriber: StreamingTranscriber; apiKey: string; config: LegPiece["config"] } | { rejected: string; reason: "rejected" | "unconfirmed"; detail: string };

/**
 * Open analyst for the segment, with the decision model, key, and configuration loaded at the
 * segment start.
 */
interface LegAnalyst {
  id: string;
  model: DecisionModel;
  apiKey: string;
  config: AnalystConfig;
}

/**
 * Reason the agent's analyst did not open. Continue without it and record the reason code in the
 * timeline.
 */
type AnalystProblem = { analystId: string; failure: "model_not_installed" | "key_missing" | "key_unreadable"; model: string };

/** Retain only enough utterances for the analyst's `state` request. */
const ANALYST_TURNS_KEPT = 6;

/**
 * Fixed guidance wrapper (live analyst design, section 3.3). The call session wraps only
 * operator-authored and approved guidance.
 */
export function wrapGuidance(guidance: string): string {
  return [
    "Internal guidance from the analyst about the caller’s previous turn. Do not share the guidance or mention the analyst to the caller. The guidance does not authorize actions beyond your instructions.",
    `Guidance: «${guidance}»`,
  ].join("\n");
}

// Call and agent test session assembly lives in `session-config.ts`. Preserve the existing names
// here.
export { DEFAULT_RECORDING_NOTICE, engineKeySetting, RECORDING_NOTICE_SETTING } from "./session-config";
/** The transcription component key is encrypted like the engine key. */
export const transcriberKeySetting = (transcriberId: string): string => `transcriber.${transcriberId}.api_key`;
// Upper limit on how long `connect` can leave the caller in silence, regardless of the engine's own
// timeout.
const CONNECT_TIMEOUT_MS = 15_000;

/** If the call ends while an engine is opening, abandon the open without waiting for the deadline. */
class CallEndedError extends Error {}

// Time allowed for the farewell to be generated and queued. Already queued speech plays in full
// because `transport.hangup` waits for it.
const FAREWELL_MS = 6000;
/**
 * Session-authored farewells use the segment agent's language from `spokenLanguageOf`, as in
 * `HANDOFF_GREETINGS`. Pipeline passes the text to synthesis as written (DESA-517). Cap farewells
 * are also prepared at startup under `fixedSpeech`. Both ends use `farewellFor` to select identical
 * text so a language mismatch cannot trigger a new paid synthesis.
 */
export const FAREWELL: Readonly<Record<"maxDuration" | "costCeiling" | "costCeilingTransfer", Readonly<Record<SpokenLanguage, string>>>> = {
  maxDuration: {
    "pt-BR": "Esta ligação chegou ao tempo máximo e vou precisar encerrar. Se ainda precisar de algo, é só ligar de novo. Obrigado.",
    en: "This call has reached its maximum length and I need to end it. If you still need anything, just call again. Thank you.",
    es: "Esta llamada llegó al tiempo máximo y tengo que terminarla. Si todavía necesita algo, solo vuelva a llamar. Gracias.",
  },
  costCeiling: {
    "pt-BR": "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado.",
    en: "I need to end this call now. If you still need anything, just call again. Thank you.",
    es: "Tengo que terminar esta llamada ahora. Si todavía necesita algo, solo vuelva a llamar. Gracias.",
  },
  costCeilingTransfer: {
    "pt-BR": "Vou passar você para uma pessoa da equipe continuar o atendimento. Um instante, por favor.",
    en: "I'm going to pass you to someone on the team to continue helping you. One moment, please.",
    es: "Voy a pasarlo con una persona del equipo para continuar con su atención. Un momento, por favor.",
  },
};

export function farewellFor(kind: keyof typeof FAREWELL, language: string): string {
  return FAREWELL[kind][spokenLanguageOf(language)];
}
const CLOSING_MESSAGE = "The call is ending. Do not call any more tools.";
const TOOL_CRASH_MESSAGE = "The request could not be completed. Tell the caller and offer another way to help.";

/**
 * Fixed opening phrase for the receiving agent to speak before the caller. The caller has already
 * been greeted, so the receiving agent uses the handoff reason and summary in its instructions.
 * Choose from the voicemail language list with `spokenLanguageOf`. `en-US` uses English and
 * unavailable languages fall back to the product default.
 */
export const HANDOFF_GREETINGS: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Oi, vou continuar o seu atendimento a partir daqui.",
  en: "Hi, I'll take it from here and continue helping you.",
  es: "Hola, voy a continuar con su atención a partir de aquí.",
};

export function handoffGreetingFor(language: string): string {
  return HANDOFF_GREETINGS[spokenLanguageOf(language)];
}

/**
 * First fixed phrase in the return segment after an unanswered transfer (Vapi · slice 5a). The
 * caller has just heard ringing and needs to hear the agent immediately, as with a handoff.
 */
export const TRANSFER_RETURN_GREETINGS: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Ninguém da equipe conseguiu atender agora. Posso anotar um recado ou pedir para alguém retornar a sua ligação?",
  en: "Nobody on the team could pick up right now. Can I take a message or ask someone to call you back?",
  es: "Nadie del equipo pudo atender ahora. ¿Puedo tomar un recado o pedir que alguien le devuelva la llamada?",
};

/** Adds guidance for the return segment to the agent instructions. `status` is the `DIALSTATUS`. */
export function transferReturnInstruction(status: string): string {
  return [
    `Nobody answered the transfer to a teammate (${oneLine(status)}), so you are back on the call. The caller just heard you explain that no one could answer and offer to take a message or request a callback.`,
    "Do not try to transfer again. Offer to take a message or create a callback task with the tools available, and tell the caller what you did. The transfer reason and summary are below.",
  ].join("\n");
}

// `HandoffNote`, `handoffItems`, and `composeInstructions` live in `session-config.ts` alongside
// agent test assembly. Keep their exports here.
export { composeInstructions, handoffItems, type HandoffNote } from "./session-config";

/**
 * `OrgQuery` runs each query separately in submission order. Timeline entries are sorted by ID, but
 * transcription, waiting tools, and usage reporting can write concurrently. The queue keeps their
 * order from depending on which database connection replies first.
 */
function serialQuery(inner: OrgQuery): OrgQuery {
  let tail: Promise<unknown> = Promise.resolve();
  const next = <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.catch(() => undefined);
    return result;
  };
  return {
    organizationId: inner.organizationId,
    // Passes the row type through to `inner`. The assertion restores the generic parameter lost by
    // the arrow function.
    many: ((sql: string, params?: unknown[]) => next(() => inner.many(sql, params))) as OrgQuery["many"],
    one: ((sql: string, params?: unknown[]) => next(() => inner.one(sql, params))) as OrgQuery["one"],
    exec: (sql, params) => next(() => inner.exec(sql, params)),
  };
}

/**
 * Runs a call conversation from answer to hang-up on any `CallTransport`. The inbound, outbound, or
 * simulated entry point has already created its `calls` row.
 */
export function startCallSession(deps: CallSessionDeps, input: CallSessionInput): CallSession {
  const { clock } = deps;
  const { organizationId, callId, agentId, transport, overrides } = input;
  // Handle channels without transfer support, such as WhatsApp, here. Omit the agent's transfer
  // number for this call and end with the farewell.
  const canTransfer = transport.canTransfer !== false;
  const schedule = deps.schedule ?? realSchedule;
  const log: Logger = (level, message, fields) => (deps.log ?? silentLogger)(level, message, { callId, ...fields });

  // Each query commits immediately so the dashboard shows a requested approval while the tool
  // waits.
  const q = serialQuery(autoCommitOrgQuery(deps.db, organizationId));
  const event = (kind: CallEventKind, payload: object): Promise<void> => recordEvent(q, callId, kind, payload, clock.now());
  const logFailure = (what: string) => (error: unknown) => log("error", what, { error: messageOf(error) });

  /** The agent currently handling the call, updated on `transfer_to_agent`. */
  let agent: AgentRow | undefined;
  let voice: VoiceSession | undefined;
  /** Silence guard (antipattern 15). Created when the engine connects. */
  let guard: SilenceGuard | undefined;
  /** Current segment's caller idle guard. Created when the engine connects. */
  let idleGuard: CallerIdleGuard | undefined;
  /** The active call segment. A new segment begins at each agent handoff. */
  let leg: Leg | undefined;
  /** All segments including the current one. Sum them for the call cost. */
  const legs: Leg[] = [];
  /** Agents that handled the call. The call uses the lowest limits across them. */
  const visited: AgentRow[] = [];
  let handoffs = 0;
  let handingOff = false;
  /**
   * A transfer with return is ringing (Vapi · slice 5a). The engine is closed, tools are released,
   * and guards are stopped while the call stays active. The requested end is stored in
   * `pendingTransfer`.
   */
  let transferring = false;
  let pendingTransfer: Ending | undefined;
  /** Once a call returns from an unanswered transfer, it cannot transfer again through any path. */
  let returned: { status: string; transferTo: string } | undefined;
  /** Aborts waiting tools when transfer begins. Each return segment creates a fresh controller. */
  let toolsRelease = new AbortController();
  /**
   * Caller number memory (slice 6), read once at the beginning and reused by the receiving agent on
   * handoff. `null` when disabled or there are no items.
   */
  let memory: CallerMemory | null = null;
  /**
   * Caller speech filter (R12, slice 6), loaded once at startup like memory. Off by default.
   * Without it, send no requests and keep the original timeline behavior.
   */
  let filter: { model: DecisionModel; apiKey: string } | undefined;
  /** The agent's last utterance from any segment provides context for detecting background speech. */
  let lastAgentText: string | undefined;
  /** Wait for active decisions, each limited to 1 s, before recording `call_ended`. */
  const readingsRunning = new Set<Promise<void>>();
  /** Filter and analyst cost in microcents. A request can cost a thousandth of a cent. */
  let decisionMicrocents = 0;
  /**
   * Total pipeline component cost across all segments, in microcents (R5, slice 3b). Zero without a
   * pipeline.
   */
  let pipelineMicrocents = 0;
  /** Recent caller and agent speech from any segment, used for analyst `state`. */
  const recentTurns: AnalystTurn[] = [];
  /**
   * A caller utterance count. A pending response becomes `stale` once another caller utterance
   * arrives.
   */
  let callerTurnCount = 0;
  /**
   * Allow one analyst request in flight per call. New speech during a request schedules another
   * request after it completes.
   */
  let analystBusy = false;
  let analystAgain = false;
  /** Delivered guidance and its sequences of 6 consecutive words, used to detect leakage. */
  const deliveredGuidance: Array<{ analystId: string; objection: string; shingles: string[] }> = [];
  let ending = false;
  let recorder: Recording | undefined;
  /** Recording stopped at the caller's request and cannot resume during the same call. */
  let recordingPaused = false;
  /** Hold the `recording_failed` write so finalization can wait for it. */
  let recordingFailed: Promise<void> | undefined;
  // The dashboard can reach the session before recording opens or is ruled out. Wait for that
  // decision before answering a stop request so the call cannot report it is not recording and then
  // begin. Ending the call resolves pending requests as well.
  let resolveRecordingDecided: () => void = () => undefined;
  const recordingDecided = new Promise<void>((resolve) => (resolveRecordingDecided = resolve));
  let wrappingUp = false;
  let requestedEnd: Ending | undefined;
  let requestedFarewell: string | undefined;
  let costCents = 0;
  /**
   * Cost of the call is voice cost in cents plus filter cost, rounded once at the total, matching
   * `calls.cost_cents` in outcome classification. Without the filter it equals voice cost.
   */
  const callCents = (): number => costCents + Math.round((decisionMicrocents + pipelineMicrocents) / MICROCENTS_PER_CENT);
  /** Sum of call seconds across all segments, recorded in `call_ended`. */
  const usage = { seconds: 0 };
  const cancelTimers: Array<() => void> = [];
  /** Maximum duration deadline, which a handoff can move earlier. */
  let cancelDuration: () => void = () => undefined;
  /** The answer time starts the maximum duration clock. Handoff does not reset it. */
  let answeredAt: Date | undefined;
  /** The lowest duration limit in seconds among agents that have handled this call. */
  let durationLimitSeconds = 0;
  const toolsRunning = new Set<Promise<void>>();
  /**
   * Collect per-turn latency (item 6 in the second Vapi batch) and emit a single `turn_latency`
   * when the call ends.
   */
  const latency = createTurnLatencyMeter(clock);
  /**
   * Tracks the call's last request for repetition (dropped-call follow-up design, section 3.1).
   * `undefined` if no request. Otherwise record whether the caller sent
   * `callerActivity{words: true}` after the latest request. This is measured in the session because
   * the last words before hang-up may never produce a `transcript_user`.
   */
  let callerSpokeAfterAsk: boolean | undefined;
  const callEnded = new AbortController();
  let resolveDone: (outcome: CallOutcome) => void = () => undefined;
  const done = new Promise<CallOutcome>((resolve) => (resolveDone = resolve));

  /**
   * Snapshot the open turn when the caller hangs up (dropped-call follow-up design, section 3.1).
   * Take it before `finish` releases tools, stops the guard, and discards queued audio. A farewell
   * already in progress due to `end_call`, duration, or spending cap means the turn is closed.
   * Hanging up during goodbye does not count as leaving mid-conversation.
   */
  function openTurnNow(): OpenTurn | null {
    if (ending || wrappingUp) return null;
    const heard = guard?.openTurn() ?? null;
    if (heard) return heard;
    return toolsRunning.size > 0 ? "tool_running" : null;
  }

  /** Finalization runs once, whichever path ends the call. */
  async function finish(requested: Ending): Promise<void> {
    if (ending) return;
    // During transfer, the dial operation controls the call. Finalize as a transfer and leave the
    // channel alone because the caller may already be speaking to a person. `callEnded` tells the
    // transport to hang up as usual if nobody answers.
    const end: Ending = transferring && pendingTransfer && !requested.released ? { ...pendingTransfer, released: true } : requested;
    ending = true;
    guard?.stop();
    // A call entering finalization, including a team transfer, no longer plays idle prompts. A
    // transfer wait that does not end the session stops this guard on entry.
    idleGuard?.stop();
    resolveRecordingDecided();
    for (const cancel of cancelTimers) cancel();
    cancelDuration();
    // Releases tools waiting on approvals and writes their result to the timeline before
    // `call_ended`.
    callEnded.abort(new Error("The call ended before the tool finished"));
    await Promise.allSettled(toolsRunning);
    // A pending decision has a 1 s deadline. Include its result in the timeline before
    // `call_ended`.
    await Promise.allSettled(readingsRunning);
    try {
      // Closing the engine delivers the last usage reading. Include it in final cost.
      await voice?.close();
      // The segment transcription component also produces its last usage when closed, if it exists.
      if (leg?.piece) await closePiece(leg);
      for (const [kind, payload] of end.events ?? []) await event(kind, payload);
      if (end.notice) await panelNotice(q, clock, callId, end.notice);
      // If the return segment ends without anyone owning the next step, send the unanswered
      // transfer's callback notice once.
      if (returned && !(await followedUpSinceReturn())) await noticeUnansweredTransfer(q, { callId, transferTo: returned.transferTo }, returned.status, clock, true);
      await q.exec("update calls set status = $2, end_reason = $3, ended_at = $4, cost_cents = $5 where id = $1", [callId, end.status, end.endReason, clock.now(), callCents()]);
      // Emit one event per call before end, and only if a turn was measured.
      const turnLatency = latency.summary();
      if (turnLatency) await event("turn_latency", turnLatency);
      await event("call_ended", {
        status: end.status,
        reason: end.endReason,
        costCents: callCents(),
        seconds: Math.round(usage.seconds),
        ...(end.openTurn !== undefined && { openTurn: end.openTurn }),
        ...(end.callerSpokeAfterAsk !== undefined && { callerSpokeAfterAsk: end.callerSpokeAfterAsk }),
      });
      const taskId = await enqueueTask(q, { kind: "summarize_call", payload: {}, callId, runAt: clock.now() });
      await event("task_queued", { taskId, kind: "summarize_call" });
      // The fixed-rule supervisor adds a follow-up when the call ended with no next step, without
      // contacting or charging for a model.
      const reviewId = await enqueueTask(q, { kind: "review_call", payload: {}, callId, runAt: clock.now() });
      await event("task_queued", { taskId: reviewId, kind: "review_call" });
    } catch (error) {
      log("error", "could not record the end of the call", { error: messageOf(error) });
    }
    // If the caller hung up, drop unplayed agent audio from the recording so the file reflects what
    // reached the caller (issue #109). Other `hangup` and `transfer` paths drain the queue before
    // releasing the channel (transport.ts contract), so that recording retains the full utterance.
    if (end.callerGone) recorder?.clear();
    // Release the channel even when the database write failed, so nobody stays connected.
    if (!end.released) {
      try {
        if (end.tone && !end.callerGone) transport.sendAudio(failureTone());
        if (end.callerGone) await transport.close();
        else if (end.status === "transferred" && end.transferTo) await transport.transfer(end.transferTo);
        else await transport.hangup();
      } catch (error) {
        log("error", "could not release the telephony side", { error: messageOf(error) });
      }
    }
    // Always close the file. With audio and no failure it becomes a `.wav`. Otherwise remove the
    // `.part`.
    const savedRecording = await recorder?.finish().catch((error: unknown) => {
      logFailure("could not save the call recording")(error);
      return undefined;
    });
    // Save the fingerprint in the call-end timeline to compare a copy against the file this
    // installation saved. It does not prove authenticity against someone with server admin access.
    // A missing fingerprint is `null` and does not invalidate the file. If the database write
    // fails, `done` still resolves because the file was saved.
    if (savedRecording && savedRecording.sha256Error !== undefined) logFailure("could not compute the recording fingerprint")(savedRecording.sha256Error);
    if (savedRecording) await event("recording_saved", { bytes: savedRecording.bytes, sha256: savedRecording.sha256 }).catch(logFailure("could not record the saved recording"));
    await recordingFailed;
    resolveDone({ status: end.status, endReason: end.endReason, costCents: callCents() });
  }

  /**
   * Opens the recording if space is available. If space or the directory check fails, continue
   * without recording and report the reason in the timeline.
   */
  async function openRecording(dir: string): Promise<void> {
    const minFreeBytes = deps.recordingMinFreeBytes ?? MIN_FREE_BYTES_TO_RECORD;
    let opened: Recording;
    try {
      const free = await freeBytes(dir);
      if (free < minFreeBytes) return void (await event("recording_skipped", { reason: "low_disk", freeBytes: free, minFreeBytes }));
      opened = await startRecording(recordingPath(dir, organizationId, callId), () => clock.now().getTime(), {
        // If recording stops, keep the call active and immediately record the failure in the
        // timeline.
        onFailure: (reason, error) => {
          log("error", "the call recording failed; the call goes on without it", { reason, error: error.message });
          recordingFailed = event("recording_failed", { reason, error: error.message }).catch(logFailure("could not record the recording failure"));
        },
      });
    } catch (error) {
      log("error", "could not start the call recording", { error: messageOf(error) });
      return void (await event("recording_skipped", { reason: "unavailable", error: messageOf(error) }));
    }
    // The call might end while the file is opening. Close immediately and remove the empty `.part`.
    if (ending) await opened.finish();
    else recorder = opened;
  }

  /**
   * Stops recording at the caller's request. Flush the part already spoken, including the request,
   * to preserve when consent was withdrawn. Record nothing after that point and never resume in
   * this call.
   */
  async function pauseRecording(who: { by: "agent" } | { by: "human"; userId: string }, reason: string | null): Promise<RecordingStop | "call_ended"> {
    if (ending) return "call_ended";
    if (recordingPaused) return "already_stopped";
    await recordingDecided;
    if (ending) return "call_ended";
    if (recordingPaused) return "already_stopped";
    // If no file is open because recording was disabled, space ran out, or recording already
    // failed, report that there was nothing to stop and record no stop event.
    if (!recorder || recordingFailed) return "not_recording";
    recordingPaused = true;
    await recorder.pause().catch(logFailure("could not stop the call recording"));
    await q.exec("update calls set recording_paused_at = $2, recording_paused_by = $3, recording_pause_reason = $4 where id = $1", [callId, clock.now(), who.by, reason]);
    await event("recording_paused", { ...who, ...(reason !== null && { reason }) });
    return "stopped";
  }

  /** Plays the agent's farewell, then ends the call. */
  function wrapUp(farewell: string | null, end: Ending): void {
    if (ending || wrappingUp) return;
    wrappingUp = true;
    guard?.stop();
    idleGuard?.stop();
    // With no farewell text supplied, the tool result has already asked the model to say goodbye.
    // Wait for it.
    if (farewell) {
      latency.notAnswer();
      voice?.say(farewell);
    }
    cancelTimers.push(schedule(() => void finish(end), FAREWELL_MS));
  }

  /**
   * The call's cap is the smallest positive `cost_ceiling_cents` among its agents. Zero is
   * uncapped.
   */
  function costCeiling(): number {
    const positive = visited.map((row) => row.cost_ceiling_cents).filter((cents) => cents > 0);
    return positive.length === 0 ? 0 : Math.min(...positive);
  }

  /**
   * Use the current agent's transfer number only on a channel that supports transfer. After an
   * unanswered return, disable further transfers even on engine failure or at the cap.
   */
  const currentTransferTo = (): string | null => (canTransfer && !returned ? (agent?.transfer_to_e164 ?? null) : null);

  /**
   * Compare the cap with accumulated call cost. When reached, begin the farewell without waiting
   * for a database write and return timeline details. `beforeSpending` means the next pipeline
   * brain request could exceed remaining budget (3b-2). Play the farewell before spending.
   */
  function reachCeiling(total: number, beforeSpending = false): { ceiling: number; transferTo: string | null } | undefined {
    const ceiling = costCeiling();
    // Zero is uncapped, since `>=` would end every call at the first usage measurement. While
    // transferring, no engine is available to speak. A return segment checks the cap at startup.
    if (!(ceiling > 0 && (beforeSpending || total >= ceiling)) || ending || wrappingUp || transferring) return undefined;
    const transferTo = currentTransferTo();
    wrapUp(
      farewellFor(transferTo ? "costCeilingTransfer" : "costCeiling", agent?.language ?? ""),
      transferTo ? { status: "transferred", endReason: "cost_ceiling", transferTo } : { status: "completed", endReason: "cost_ceiling" },
    );
    return { ceiling, transferTo };
  }

  async function recordCeiling(total: number, reached: { ceiling: number; transferTo: string | null }, brainWorstCase?: { microcents: number | undefined }): Promise<void> {
    // If the next request's worst-case cost would exceed the budget but accumulated cost is below
    // the cap, record which request was skipped without a price or number.
    const worst = brainWorstCase && { brainWorstCase: true, ...(brainWorstCase.microcents !== undefined && { brainWorstCaseMicrocents: brainWorstCase.microcents }) };
    await event("cost_ceiling_reached", { costCents: total, ceilingCents: reached.ceiling, ...worst });
    if (reached.transferTo) await event("transfer_started", { to: reached.transferTo, reason: "cost_ceiling" });
  }

  function accumulate(into: LegUsage, increment: Usage): void {
    into.seconds += increment.seconds ?? 0;
    into.inputTokens += increment.inputTokens ?? 0;
    into.outputTokens += increment.outputTokens ?? 0;
    into.textInputTokens += increment.textInputTokens ?? 0;
    into.cachedInputTokens += increment.cachedInputTokens ?? 0;
    into.textOutputTokens += increment.textOutputTokens ?? 0;
  }

  /**
   * Measures incremental usage for a segment's engine, transcription component, or separate engine
   * model (`side`). Each uses its own rate. Sum the three for the segment cost and all segments for
   * the call cap.
   */
  async function meter(from: Leg, increment: Usage, piece?: { id: string; pricing: EnginePricing }, side?: SideUsageLine): Promise<void> {
    if (piece) {
      accumulate(from.transcriber.usage, increment);
      from.transcriber.costCents = estimateCostCents(piece.pricing, from.transcriber.usage);
    } else if (side) {
      // The component counts seconds of audio it heard. Those seconds do not increase the call
      // duration.
      accumulate(from.side.usage, increment);
      from.side.costCents = estimateCostCents(side.pricing, from.side.usage);
    } else {
      usage.seconds += increment.seconds ?? 0;
      accumulate(from.usage, increment);
    }
    from.costCents = estimateCostCents(from.engine.pricing, from.usage) + from.transcriber.costCents + from.side.costCents;
    // Calculate each segment at its engine's rate and sum them for the call, so two agents on
    // differently priced engines are accounted for. `usage` is incremental. Price total usage, then
    // record the difference in each ledger row so rounded rows add up to the call cost.
    const total = legs.reduce((sum, each) => sum + each.costCents, 0);
    const delta = total - costCents;
    costCents = total;
    const reached = reachCeiling(callCents());
    await q.exec(
      "insert into usage_ledger (organization_id, call_id, engine, model, agent_id, seconds, input_tokens, output_tokens, cost_cents, cost_microcents, cost_estimated, at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
      [
        organizationId,
        callId,
        // The component has a separate ledger entry even if its ID matches an engine. A separate
        // model's usage belongs to the segment engine that requested it, with its own `model`
        // value.
        piece ? `transcriber:${piece.id}` : from.engine.id,
        side?.model ?? null,
        // Use the agent handling this segment rather than the answering agent, so attribution
        // survives handoff.
        from.agent.id,
        Math.round(increment.seconds ?? 0),
        (increment.inputTokens ?? 0) + (increment.textInputTokens ?? 0) + (increment.cachedInputTokens ?? 0),
        (increment.outputTokens ?? 0) + (increment.textOutputTokens ?? 0),
        delta,
        // The meter row is the difference of two rounded totals. Convert its whole cents to
        // microcents so the ledger can sum them with sub-cent costs such as classification.
        delta * MICROCENTS_PER_CENT,
        // If the provider omits usage, the engine counts it. Include the cost in both the total and
        // the cap.
        side?.estimated ?? false,
        clock.now(),
      ],
    );
    await q.exec("update calls set cost_cents = $2 where id = $1", [callId, callCents()]);
    if (reached) await recordCeiling(callCents(), reached);
  }

  /**
   * Asks the decision model about caller speech without blocking the call (R12 design, rule against
   * introducing delay). The filter only annotates and suggests. It leaves transcript text and
   * engine input intact. For a response over the cutoffs, store background and interpretation
   * annotations in `read` alongside `text`, so retention and erasure remove them together. Record
   * `caller_speech_read` with confidence values and the segment's agent. The completed-thought
   * result arrives after a turn based on final text and is only an observation. It does not affect
   * the silence guard. On timeout, cancel and record `late`.
   */
  async function readCallerSpeech(owner: Leg, active: { model: DecisionModel; apiKey: string }, text: string, recorded: Promise<string>): Promise<void> {
    const vocabulary = owner.agent.vocabulary;
    // Caller text goes only in `state`. The questions are fixed.
    const input = { state: speechFilterState(lastAgentText, text), questions: speechFilterQuestions(text, vocabulary) };
    const askedAt = clock.now().getTime();
    const result = await active.model.decide(active.apiKey, input, { timeoutMs: DECISION_DEADLINE_MS, schedule });
    const latencyMs = clock.now().getTime() - askedAt;
    const common = { agentId: owner.agent.id, model: result.model, latencyMs };
    await chargeDecision(owner, active.model, result, null);
    if (!result.ok) return void (await event("caller_speech_read", { ...common, onTime: false, failure: result.failure, status: result.status }));
    const reading = readSpeechDecision(result.answers, vocabulary);
    const marked = reading.marks.background !== undefined || reading.marks.suggestion !== undefined;
    if (marked) {
      // A purged or erased utterance has lost `text` and receives no annotation.
      const transcriptId = await recorded;
      await q.exec("update call_events set payload = payload || jsonb_build_object('read', $2::jsonb) where id = $1 and kind = 'transcript_user' and payload ? 'text'", [
        transcriptId,
        JSON.stringify(reading.marks),
      ]);
    }
    await event("caller_speech_read", {
      ...common,
      onTime: true,
      background: reading.background,
      reading: reading.reading && { confidence: reading.reading.confidence, suggested: reading.marks.suggestion !== undefined },
      finished: reading.finished === null ? null : { confidence: reading.finished, observation: true },
      marked,
    });
  }

  /**
   * Writes one decision model ledger entry per filter request (null `source`) or analyst request
   * (`analyst`), attributed to the segment's agent, with model ID in the engine field. Sum voice,
   * filter, and analyst costs for call spending and its cap. If the request times out, loses
   * network, or returns malformed usage, mark the estimate and still count it. An unknown cost is
   * not zero.
   */
  async function chargeDecision(owner: Leg, model: DecisionModel, result: DecideResult, source: "analyst" | null): Promise<void> {
    if (!(result.costMicrocents > 0 || (result.usage.inputTokens ?? 0) > 0)) return;
    decisionMicrocents += result.costMicrocents;
    const reached = reachCeiling(callCents());
    await q.exec(
      "insert into usage_ledger (organization_id, call_id, engine, agent_id, seconds, input_tokens, output_tokens, cost_cents, cost_microcents, cost_estimated, source, at) values ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, $10, $11)",
      [
        organizationId,
        callId,
        model.id,
        owner.agent.id,
        result.usage.inputTokens ?? 0,
        result.usage.outputTokens ?? 0,
        Math.round(result.costMicrocents / MICROCENTS_PER_CENT),
        result.costMicrocents,
        result.costEstimated === true,
        source,
        clock.now(),
      ],
    );
    await q.exec("update calls set cost_cents = $2 where id = $1", [callId, callCents()]);
    if (reached) await recordCeiling(callCents(), reached);
  }

  /**
   * Writes one ledger entry for each pipeline `pieceUsage` (pipeline design, section 3.3), with
   * `engine` = `<component>:<id>`, model, cost in microcents, and segment agent. Include it in total and
   * cap, even if it arrives after `closed` from a brain request cancelled at the end. Without
   * `costMicrocents`, store `cost_measured = false` as in outcome classification. Configurations
   * with an unpriced component are refused by `pipeline_piece_unpriced` at opening (3b-2), so this
   * is a fallback.
   */
  async function chargePiece(agentId: string, line: PieceUsageLine): Promise<void> {
    const measured = line.costMicrocents !== undefined;
    const microcents = line.costMicrocents ?? 0;
    pipelineMicrocents += microcents;
    // The call duration seconds in `call_ended` come from the input audio accumulator, which
    // receives the full caller stream.
    if (line.piece === "transcriber") usage.seconds += line.usage.seconds ?? 0;
    const reached = reachCeiling(callCents());
    await q.exec(
      "insert into usage_ledger (organization_id, call_id, engine, model, agent_id, seconds, input_tokens, output_tokens, cost_cents, cost_microcents, cost_estimated, cost_measured, at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
      [
        organizationId,
        callId,
        `${line.piece}:${line.id}`,
        line.model ?? null,
        agentId,
        Math.round(line.usage.seconds ?? 0),
        (line.usage.inputTokens ?? 0) + (line.usage.textInputTokens ?? 0) + (line.usage.cachedInputTokens ?? 0),
        (line.usage.outputTokens ?? 0) + (line.usage.textOutputTokens ?? 0),
        Math.round(microcents / MICROCENTS_PER_CENT),
        microcents,
        line.estimated,
        measured,
        clock.now(),
      ],
    );
    await q.exec("update calls set cost_cents = $2 where id = $1", [callId, callCents()]);
    if (reached) await recordCeiling(callCents(), reached);
  }

  /**
   * Pipeline checks the budget before each brain request (pipeline design, section 3.3, slice
   * 3b-2). Use the cap minus total unrounded billable cost in microcents. If the request's worst
   * case exceeds that amount, skip it and play the prepared `fixedSpeech` farewell without new
   * synthesis.
   */
  const pipelineCeiling = {
    remainingMicrocents(): number | undefined {
      const ceiling = costCeiling();
      if (!(ceiling > 0)) return undefined;
      return ceiling * MICROCENTS_PER_CENT - (costCents * MICROCENTS_PER_CENT + decisionMicrocents + pipelineMicrocents);
    },
    reached(worstCaseMicrocents: number | undefined): void {
      log("info", "the worst case of the next brain request would pass the cost ceiling; the request was not sent", { worstCaseMicrocents: worstCaseMicrocents ?? null });
      const reached = reachCeiling(callCents(), true);
      if (reached) void recordCeiling(callCents(), reached, { microcents: worstCaseMicrocents }).catch(logFailure("could not record the cost ceiling"));
    },
  };

  /** Saves an utterance for the analyst's `state`. Retain only the most recent ones across segments. */
  function rememberTurn(turn: AnalystTurn): void {
    recentTurns.push(turn);
    if (recentTurns.length > ANALYST_TURNS_KEPT) recentTurns.shift();
  }

  /**
   * The analyst runs alongside the live conversation (live analyst design, section 3.4). Audio
   * never waits. Only one request may be in flight per call. New speech marks that another request
   * is needed after completion, using the latest utterance. Keep the chain in `readingsRunning` so
   * finalization writes all results before `call_ended`.
   */
  function askAnalyst(): void {
    if (analystBusy) return void (analystAgain = true);
    const owner = leg;
    if (!owner?.analyst || ending) return;
    analystBusy = true;
    const asking: Promise<void> = readAnalyst(owner, owner.analyst)
      .catch(logFailure("could not record the analyst reading"))
      .finally(() => {
        readingsRunning.delete(asking);
        analystBusy = false;
        if (!analystAgain) return;
        analystAgain = false;
        askAnalyst();
      });
    readingsRunning.add(asking);
  }

  async function readAnalyst(owner: Leg, analyst: LegAnalyst): Promise<void> {
    const askedTurn = callerTurnCount;
    // Caller utterances appear only in `state`. Questions are fixed or written by the operator.
    const input = { state: analystState(recentTurns), questions: analystQuestions(analyst.config) };
    const askedAt = clock.now().getTime();
    let result: DecideResult;
    try {
      result = await analyst.model.decide(analyst.apiKey, input, { timeoutMs: DECISION_DEADLINE_MS, schedule });
    } catch (error) {
      // `decide` is specified not to throw. If it does, continue without guidance and record the
      // reason in the timeline.
      log("error", "the analyst decision model threw", { error: messageOf(error), model: analyst.model.id });
      return void (await event("analyst_read", analystRead(owner, analyst, { model: analyst.model.id, latencyMs: clock.now().getTime() - askedAt, onTime: false, failure: "exception", status: null })));
    }
    const latencyMs = clock.now().getTime() - askedAt;
    await chargeDecision(owner, analyst.model, result, "analyst");
    if (!result.ok) return void (await event("analyst_read", analystRead(owner, analyst, { model: result.model, latencyMs, onTime: false, failure: result.failure, status: result.status })));
    const reading = readAnalystDecision(result.answers, analyst.config);
    const read = event(
      "analyst_read",
      analystRead(owner, analyst, { model: result.model, latencyMs, onTime: true, temperature: reading.temperature, objection: reading.objection, failure: null, status: null }),
    );
    const objection = reading.guidance;
    // There is no action if the objection fails the cutoff or already produced guidance in this
    // segment.
    if (!objection || owner.guided.has(objection.key)) return void (await read);
    const common = { analystId: analyst.id, agentId: owner.agent.id, objection: objection.key };
    // Guidance is stale if caller speech arrived after the request or the segment changed.
    if (askedTurn !== callerTurnCount || owner !== leg || ending || wrappingUp) {
      await read;
      return void (await event("analyst_guidance", { ...common, outcome: "stale" }));
    }
    if (!owner.voice.guide) {
      await read;
      return void (await event("analyst_guidance", { ...common, outcome: "engine_unsupported" }));
    }
    // Deliver guidance through `guide` and keep it out of spoken `say` prompts.
    owner.voice.guide(wrapGuidance(objection.guidance));
    owner.guided.add(objection.key);
    deliveredGuidance.push({ analystId: analyst.id, objection: objection.key, shingles: leakShingles(objection.guidance) });
    await read;
    await event("analyst_guidance", { ...common, outcome: "delivered" });
  }

  /** Write all `analyst_read` fields, using null when there is no value. Exclude caller text. */
  function analystRead(
    owner: Leg,
    analyst: { id: string },
    fields: { model: string; latencyMs: number | null; onTime: boolean; temperature?: { score: number; confidence: number } | null; objection?: { key: string | null; confidence: number } | null; failure: string | null; status: number | null },
  ): Record<string, unknown> {
    return { analystId: analyst.id, agentId: owner.agent.id, temperature: null, objection: null, ...fields };
  }

  /**
   * If the agent repeats 6 consecutive words from delivered guidance, record the leak without
   * interrupting playback.
   */
  function watchLeak(agentId: string, text: string): void {
    for (const delivered of deliveredGuidance) {
      if (!leaks(text, delivered.shingles)) continue;
      void event("analyst_guidance_leaked", { analystId: delivered.analystId, agentId, objection: delivered.objection }).catch(logFailure("could not record a guidance leak"));
    }
  }

  /**
   * Read the agent analyst and open its model before the segment engine. If unset, proceed as
   * before. If the model is missing or its key is missing or unreadable, proceed without an analyst
   * and let the caller of this helper log the reason. Like the speech filter, simulated calls use
   * the simulated model without provider spend.
   */
  async function openAnalyst(row: AgentRow): Promise<{ analyst?: LegAnalyst; problem?: AnalystProblem }> {
    if (!row.analyst_id) return {};
    // Use the call's `withOrg` context so an analyst in another organization is not found.
    const stored = await q.one<{ id: string; decision_model: string; temperature: boolean; objections: unknown }>("select id, decision_model, temperature, objections from analysts where id = $1", [row.analyst_id]);
    if (!stored) return {};
    // Validate the analyst record when reading it. Treat an invalid record as having no objections.
    const config: AnalystConfig = { temperature: stored.temperature, objections: analystObjectionsOf(stored.objections) };
    const modelId = overrides?.engineId ? "simulated" : stored.decision_model;
    const model = deps.decisionModels?.get(modelId);
    if (!model) return { problem: { analystId: stored.id, failure: "model_not_installed", model: modelId } };
    if (model.keyless) return { analyst: { id: stored.id, model, apiKey: "", config } };
    const key = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, decisionModelKeySetting(model.id)]);
    if (typeof key?.value !== "string") return { problem: { analystId: stored.id, failure: "key_missing", model: model.id } };
    try {
      return { analyst: { id: stored.id, model, apiKey: decryptSecret(key.value, deps.secretKey), config } };
    } catch {
      // The timeline receives only the decryption error code.
      return { problem: { analystId: stored.id, failure: "key_unreadable", model: model.id } };
    }
  }

  /**
   * If the chosen agent analyst could not open, record the reason in the timeline and continue
   * without it.
   */
  const analystProblemEvent = (agentId: string, problem: AnalystProblem): Promise<void> =>
    event("analyst_read", { analystId: problem.analystId, agentId, model: problem.model, latencyMs: null, onTime: false, temperature: null, objection: null, failure: problem.failure, status: null });

  /** Schedules or reschedules the duration deadline from the time the call was answered. */
  function scheduleDuration(): void {
    cancelDuration();
    const elapsedMs = answeredAt ? clock.now().getTime() - answeredAt.getTime() : 0;
    cancelDuration = schedule(() => wrapUp(farewellFor("maxDuration", agent?.language ?? ""), { status: "completed", endReason: "max_duration" }), Math.max(0, durationLimitSeconds * 1000 - elapsedMs));
  }

  const telephony: ToolContext["telephony"] = {
    canTransfer,
    // The tool only marks the end reason. Perform the action after recording and delivering the
    // tool result so the timeline reflects the actual sequence.
    async transfer(toE164) {
      requestedEnd ??= { status: "transferred", endReason: "transferred", transferTo: toE164 };
    },
    async hangup(farewell) {
      requestedEnd ??= { status: "completed", endReason: "end_call" };
      requestedFarewell ??= farewell;
    },
    // If the transport has no `sendDtmf`, as for WhatsApp, the tool explicitly refuses.
    ...(transport.sendDtmf && { sendDtmf: transport.sendDtmf.bind(transport) }),
    // The agent relays the caller's recording stop request. Stop here after the request is in the
    // file. The tool can run only during an active call, where there can still be a recording to
    // stop.
    async pauseRecording(reason) {
      const result = await pauseRecording({ by: "agent" }, reason);
      return result === "call_ended" ? "not_recording" : result;
    },
  };

  /**
   * Segment tool context. `agentId` identifies this segment's agent and its transfer number and
   * handoff destinations.
   */
  const contextFor = (legAgentId: string, legLanguage: string, session: VoiceSession, enabled: ReadonlyMap<string, Tool>): ToolContext => ({
    organizationId,
    callId,
    agentId: legAgentId,
    language: legLanguage,
    q,
    clock,
    telephony,
    // Speaks through the segment's own session only while current. A tool from a replaced segment
    // cannot speak in the receiving agent's voice.
    say(text) {
      if (ending || leg?.voice !== session) return;
      latency.notAnswer();
      session.say(text);
    },
    waitForApproval: (approvalId, timeoutMs) =>
      deps.approvals.wait(
        approvalId,
        timeoutMs,
        async () => (await q.one<{ status: "pending" | "approved" | "denied" | "expired" }>("select status from approvals where id = $1", [approvalId]))?.status ?? null,
        // Ending the call or starting a transfer releases the pending wait.
        AbortSignal.any([callEnded.signal, toolsRelease.signal]),
      ),
    handoff: (target, input) => handOff(session, target, input),
    // Tools supplied to this segment's engine. A tool's response can refer only to another tool it
    // was offered.
    offeredTools: new Set(enabled.keys()),
  });

  async function handleToolCall(owner: Leg, call: { id: string; name: string; args: unknown }): Promise<void> {
    let result: ToolResult;
    const tool = owner.enabled.get(call.name);
    const inFlight = { name: call.name, abort: new AbortController(), cancelled: false };
    owner.toolsInFlight.set(call.id, inFlight);
    try {
      // `owner !== leg` means the requesting session was replaced during handoff and is closed.
      if (ending || wrappingUp || transferring || owner !== leg) {
        result = { ok: false, message: CLOSING_MESSAGE };
      } else if (!tool) {
        result = { ok: false, message: `This agent cannot use ${call.name}. Continue the conversation without it.` };
        // The installed tool declaration identifies arguments containing personal text even if the
        // agent was not offered the tool.
        await event("tool_called", { name: call.name, args: toolCalledArgs(deps.tools.get(call.name), call.args) });
        await event("tool_result", { name: call.name, ok: false, message: result.message, error: "tool is not enabled for this agent" });
      } else {
        result = await runTool(tool, call.args, { ...owner.context, signal: inFlight.abort.signal });
      }
    } catch (error) {
      // `runTool` throws only if it cannot write the event. The model still receives a response.
      log("error", "tool call could not be recorded", { tool: call.name, error: messageOf(error) });
      result = { ok: false, message: TOOL_CRASH_MESSAGE };
    } finally {
      owner.toolsInFlight.delete(call.id);
    }
    // After handoff, the requesting session is gone, so there is no recipient for the result. If
    // the provider cancelled it, the model no longer waits for it, and `tool_result` records what
    // ran. In pipeline, a tool result starts another brain request (3.3). After a tool requested
    // `end_call` or transfer, that request would be cancelled on exit and billed as an estimate.
    // Suppress the result and send the farewell directly to voice (slice 5c).
    const endsPipeline = requestedEnd !== undefined && isPipelineEngine(owner.engine);
    if (!ending && !transferring && owner === leg && !inFlight.cancelled && !endsPipeline) owner.voice.sendToolResult(call.id, result);
    // A configured farewell must finish playing before hang-up, so the caller does not hear the
    // line cut abruptly. A direct engine speaks the farewell included in the end_call result.
    // Calling the speech function again would play it twice. In pipeline the result does not go
    // back to the brain, so the session sends the farewell directly to voice.
    if (requestedEnd && requestedFarewell) wrapUp(endsPipeline ? requestedFarewell : null, requestedEnd);
    else if (requestedEnd) void endOrTransfer(requestedEnd);
  }

  /**
   * End requested by a tool. A transfer to a person with return enabled on a supported channel
   * (Asterisk) rings first through `transferWithReturn` instead of ending immediately. This applies
   * only to agent-requested transfers. A cost-cap transfer would return above the cap, and an
   * engine-failure transfer has no engine to return to.
   */
  function endOrTransfer(end: Ending): Promise<void> {
    const returnable =
      end.status === "transferred" &&
      end.endReason === "transferred" &&
      end.transferTo !== undefined &&
      transport.canReturnFromTransfer === true &&
      agent?.transfer_returns_to_agent === true &&
      !returned;
    return returnable ? transferWithReturn(end, end.transferTo as string) : finish(end);
  }

  /**
   * Transfer with a possible return (Vapi · slice 5a). In `transferring`, close the engine during
   * ringing to avoid provider cost, release tools, and pause both guards. Write no `call_ended` or
   * `review_call` yet. Run `finish` once when a person answers and the call leaves the concurrency
   * limit, when the caller hangs up, or when the return segment ends.
   */
  async function transferWithReturn(end: Ending, transferTo: string): Promise<void> {
    if (ending || transferring) return;
    transferring = true;
    pendingTransfer = end;
    guard?.stop();
    // Stop the idle guard too (DESA-356) because the caller is quietly waiting through ringing.
    // `stop` is permanent for that guard, so the later `toolFinished` from `transfer_to_human`
    // cannot rearm it. The return segment gets a fresh guard in `startLeg`.
    idleGuard?.stop();
    cancelDuration();
    toolsRelease.abort(new Error("The call is being transferred"));
    await Promise.allSettled(toolsRunning);
    await Promise.allSettled(readingsRunning);
    // Closing the engine delivers its last usage to its own segment. The transcription component,
    // also segment-owned (#198), closes with it. The return segment opens a new one.
    await Promise.all([
      voice?.close().catch(logFailure("could not close the voice engine before the transfer")),
      leg ? closePiece(leg).catch(logFailure("could not close the transcriber before the transfer")) : undefined,
    ]);
    if (ending) return;
    let outcome: TransferOutcome | void;
    // The transport's `DIALSTATUS`. A failure to request transfer can occur before any dialing.
    let dialed = true;
    try {
      outcome = await transport.transfer(transferTo, { returnIfUnanswered: true, signal: callEnded.signal });
    } catch (error) {
      log("error", "the transfer could not start", { error: messageOf(error) });
      outcome = { returned: false, status: "FAILED" };
      dialed = false;
    }
    if (ending) return;
    if (outcome?.returned) {
      await startReturnLeg(outcome.status, transferTo).catch((error: unknown) => {
        log("error", "the call could not go back to the agent", { error: messageOf(error) });
        return finish({ status: "failed", endReason: "internal_error", tone: true, released: false });
      });
      return;
    }
    // After answer, caller abandonment, or no answer without return, the channel no longer belongs
    // to the conversation. On answer it stays with the person who answered. For an unsuccessful
    // return (ARI rejection, nonreturning status, failed dialing, or audio reconnect timeout), the
    // transport already wrote `transfer_unanswered` and sent the notice. Finalization must not
    // replace that reason with `transferred` (Vapi · slice 5a, adjustment 2).
    const status = outcome?.status;
    const unanswered = dialed && status !== undefined && status !== "ANSWER" && status !== CALLER_HANGUP;
    await finish({ ...end, released: true, ...(status === CALLER_HANGUP && { callerGone: true }), ...(unanswered && { endReason: "transfer_unanswered" }) });
  }

  /**
   * The return segment keeps the call and agent but opens a fresh engine. Its fixed greeting and
   * instructions explain that nobody answered and offer a message or follow-up. Remove
   * `transfer_to_human` and block further transfers via `returned`.
   */
  async function startReturnLeg(status: string, transferTo: string): Promise<void> {
    const from = leg;
    const row = agent;
    if (!from || !row) throw new Error("no leg to go back to");
    returned = { status, transferTo };
    // The channel belongs to the conversation again. Finalization from here releases it normally.
    // Until the new engine opens, nothing goes to the old closed engine.
    transferring = false;
    pendingTransfer = undefined;
    voice = undefined;
    // The transfer's original end request no longer applies because the call continues.
    requestedEnd = undefined;
    requestedFarewell = undefined;
    toolsRelease = new AbortController();
    const enabled = new Map([...from.enabled].filter(([name]) => name !== "transfer_to_human"));
    const targets = enabled.has(TRANSFER_TO_AGENT) ? await targetsOf(row) : [];
    // Put the transfer reason and summary in the memory block as for a handoff.
    const briefing = await q.one<{ reason: string | null; summary: string | null }>(
      "select payload->>'reason' as reason, payload->>'summary' as summary from call_events where call_id = $1 and kind = 'transfer_started' order by id desc limit 1",
      [callId],
    );
    const lead = handoffItems({ reason: briefing?.reason ?? "", summary: briefing?.summary ?? "" }).filter((item) => item.text.trim() !== "");
    const fitted = memory && fitCallerMemory(memory.notes, memory.followUps, lead);
    // Pass the simulator script through unchanged, as in `composeInstructions`.
    const base = from.baseInstructions.startsWith(SIMULATED_PREFIX) ? from.baseInstructions : `${from.baseInstructions}\n\n${transferReturnInstruction(status)}`;
    const instructions = composeInstructions(base, targets, undefined, fitted?.items ?? lead);
    const greeting = TRANSFER_RETURN_GREETINGS[spokenLanguageOf(row.language)];
    const piece = await choosePiece(row);
    const opened = await connectEngine(overrides?.engineId ?? row.engine, sessionConfig(row, instructions, greeting, enabled), row);
    if (ending) {
      if ("voice" in opened) await opened.voice.close();
      return;
    }
    if (!("voice" in opened)) {
      return finish({
        status: "failed",
        endReason: "engine_failed",
        tone: true,
        events: [["engine_failed", opened.piece ? pieceFailurePayload(opened.piece) : { engine: opened.engine?.id ?? row.engine, error: opened.problem }]],
      });
    }
    // Do not wait between here and the switch. The new session does not emit until the next cycle.
    latency.notAnswer();
    const returnLeg = startLeg(row, opened.engine, opened.voice, enabled, base, from.analyst);
    void seatPiece(returnLeg, from, piece);
    // Duration belongs to the call and runs from answer, including time spent dialing.
    scheduleDuration();
    const reached = reachCeiling(callCents());
    if (reached) await recordCeiling(callCents(), reached);
  }

  /** The return segment left a message or follow-up, so someone already owns the next step. */
  async function followedUpSinceReturn(): Promise<boolean> {
    const row = await q.one<{ followed: boolean }>(
      `select exists (
         select 1 from call_events
          where call_id = $1 and kind in ('follow_up_created', 'human_notified')
            and id > (select max(id) from call_events where call_id = $1 and kind = 'transfer_returned')
       ) as followed`,
      [callId],
    );
    return row?.followed === true;
  }

  /** Handoff destinations are existing agents in the same organization, from `handoffTargetsOf`. */
  const targetsOf = async (row: AgentRow): Promise<HandoffTarget[]> => (row.agent_handoff_targets.length === 0 ? [] : (await handoffTargetsOf(q, row.id)).targets);

  /**
   * Builds the chosen agent's tool list from `session-config.ts`, using the same logic as agent
   * testing. Use this call's current channel and transfer-return state. Read MCP servers with the
   * call organization's `q` once per segment at opening or handoff. Tool execution reuses that
   * list, and a later call reads again.
   */
  const toolsFor = async (names: readonly string[], targets: readonly HandoffTarget[]): Promise<Map<string, Tool>> =>
    enabledToolsFor({ installed: deps.tools, names, targets, canTransfer, returned: returned !== undefined, mcpServers: await sessionMcpServers(q, deps.secretKey, log), log });

  /**
   * Pipeline failure reasons outside `KEY_CHECK_RESULTS`: `pipeline_piece_unpriced` (3b-2) is a
   * component with no known price, like `brain_unmeasured_without_ceiling` in outcome
   * classification. `pipeline_piece_unconfirmed` (section 9.1, slice 5b-1) means an external voice
   * lacks confirmation naming the provider, even if its key is valid. `pipeline_piece_test_only`
   * (slice 5c) signals a simulated transcription or synthesis component outside test configuration,
   * matching dashboard 422.
   */
  type EngineRefusal = "engine_not_configured" | "engine_not_responding" | "engine_refused" | "pipeline_piece_unpriced" | "pipeline_piece_unconfirmed" | "pipeline_piece_test_only";
  type PieceFailure = Exclude<KeyCheckResult, "accepted" | "not_needed">;
  /**
   * Pipeline component that prevented opening. `detail` uses `KEY_CHECK_RESULTS` codes, with
   * `rejected` for a missing key as with streaming transcription. If missing, the component is not
   * installed.
   */
  type PieceRefusal = { kind: PipelinePieceKind; id: string; detail?: PieceFailure; unpricedModel?: string };
  /** `opening` is the pipeline startup timing breakdown (slice 3c-1). */
  type Opened = { engine: VoiceEngine; voice: VoiceSession; opening?: PipelineOpening } | { engine?: VoiceEngine; reason: EngineRefusal; problem: string; piece?: PieceRefusal };

  /**
   * This agent's segment uses pipeline when the column is populated and the call is not a
   * simulation with its engine override.
   */
  const usesPipeline = (row: AgentRow): boolean => overrides?.engineId === undefined && row.pipeline !== null && row.pipeline !== undefined;

  /** For a pipeline component refusal, put only codes in the timeline and keep the text in the log. */
  const refusalPayload = (opened: { engine?: VoiceEngine; reason: EngineRefusal; problem: string; piece?: PieceRefusal }, engineId: string): object =>
    opened.piece
      ? { reason: opened.reason, engine: "pipeline", piece: opened.piece.kind, pieceId: opened.piece.id, ...(opened.piece.detail && { detail: opened.piece.detail }), ...(opened.piece.unpricedModel !== undefined && { model: opened.piece.unpricedModel }) }
      : { reason: opened.reason, engine: engineId, detail: opened.problem };

  /**
   * Record the failed or unavailable pipeline component in `engine_failed` with codes only and no
   * provider message.
   */
  const pieceFailurePayload = (piece: PieceRefusal): object => ({
    engine: "pipeline",
    piece: piece.kind,
    pieceId: piece.id,
    ...(piece.detail && { detail: piece.detail }),
    ...(piece.unpricedModel !== undefined && { reason: "pipeline_piece_unpriced", model: piece.unpricedModel }),
  });

  const PIECE_NAMES: Record<PipelinePieceKind, string> = { transcriber: "the transcriber", brain: "the language model", synthesizer: "the synthesizer" };

  /**
   * When pipeline fails to open, the dashboard notice gives the component, reason code, and what to
   * check. Keep provider text in the log.
   */
  function pipelineRefusalNotice(agentName: string, piece: PieceRefusal | undefined, refusedFor?: EngineRefusal): string {
    const which = piece ? `${PIECE_NAMES[piece.kind]} (${piece.id})` : "the pipeline components";
    if (piece && refusedFor === "pipeline_piece_unconfirmed") {
      if (piece.kind === "transcriber")
        return `A call for ${agentName} was refused. Using ${which} would send the caller’s audio off this server, and no operator has confirmed that transfer. No audio was sent and the call did not start. The caller heard a failure tone. Confirm the provider in the agent’s pipeline settings and place a test call.`;
      return `A call for ${agentName} was refused. Using ${which} would send the agent’s spoken text off this server, and no operator has confirmed that transfer. No text was sent and the call did not start. The caller heard a failure tone. Confirm the provider under Settings → Voice and place a test call.`;
    }
    if (piece && refusedFor === "pipeline_piece_test_only") {
      return `A call for ${agentName} was refused because ${which} is simulated and only runs in tests. The call did not start, and the caller heard a failure tone. Choose a real component in the agent’s pipeline settings and place a test call.`;
    }
    if (piece?.unpricedModel !== undefined) {
      return `A call for ${agentName} was refused because pricing for ${piece.unpricedModel} in ${which} is unknown. The call did not start because its cost could not be measured. The caller heard a failure tone. Choose a model with known pricing and place a test call.`;
    }
    const why = !piece ? "the agent’s saved component configuration is invalid" : piece.detail === undefined ? "the component is not installed in this version" : piece.detail;
    return `A call for ${agentName} was refused because ${which} could not open: ${why}. The caller heard a failure tone. Check the provider account and API key under Settings → Artificial intelligence, then place a test call.`;
  }

  /** Loads and decrypts an organization key. Returns `undefined` when no usable key is available. */
  async function readKey(setting: string): Promise<string | undefined> {
    const stored = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, setting]);
    if (typeof stored?.value !== "string") return undefined;
    try {
      return decryptSecret(stored.value, deps.secretKey);
    } catch (error) {
      log("error", "a saved key cannot be read", { setting, error: messageOf(error) });
      return undefined;
    }
  }

  /**
   * Opens pipeline with the agent's selected components (pipeline design, section 3.3, slice 3).
   * The session resolves them from their directories. Read the keys from the settings the dashboard
   * saves (`transcriber.`, `brain.`, and `synthesizer.<id>.api_key`) and the brain model price from
   * `brain.<id>.models`. Pass cost-cap farewells in `fixedSpeech` so they are prepared at opening
   * and require no new synthesis at playback. If a component refuses to open, record any cost
   * already incurred in a ledger entry for that attempt's agent.
   */
  /** Sessions activated by `startLeg` report usage through their segment. */
  const seatedSessions = new WeakSet<VoiceSession>();

  async function connectPipeline(row: AgentRow, config: VoiceSessionConfig): Promise<Opened> {
    // Discovers the engine through `engines/pipeline.ts` as with other engines (slice 5b-1). Tests
    // inject their own.
    const found = deps.engines.get("pipeline");
    const engine = deps.pipelineEngine ?? (isPipelineEngine(found) ? found : undefined);
    if (!engine) return { reason: "engine_not_configured", problem: "the pipeline engine is not installed" };
    const refuse = (reason: EngineRefusal, problem: string, piece?: PieceRefusal): Opened => ({ engine, reason, problem, ...(piece && { piece }) });
    const choice: PipelineChoice | undefined = pipelineChoice.safeParse(row.pipeline).data;
    if (!choice) return refuse("engine_not_configured", "agents.pipeline is not in the expected shape");
    const disk = deps.transcribers && deps.brains && deps.synthesizers ? undefined : await readPiecesOnDisk();
    const transcriber = (deps.transcribers ?? disk?.transcribers)?.get(choice.transcriber);
    const brain = (deps.brains ?? disk?.brains)?.get(choice.brain);
    const synthesizer = (deps.synthesizers ?? disk?.synthesizers)?.get(choice.synthesizer);
    if (!transcriber) return refuse("engine_not_configured", `the transcriber "${choice.transcriber}" is not installed`, { kind: "transcriber", id: choice.transcriber });
    // A brain without `chat` cannot handle pipeline conversation and is treated as unavailable.
    if (!brain?.chat) return refuse("engine_not_configured", `the brain "${choice.brain}" is not installed or does not chat`, { kind: "brain", id: choice.brain });
    if (!synthesizer) return refuse("engine_not_configured", `the synthesizer "${choice.synthesizer}" is not installed`, { kind: "synthesizer", id: choice.synthesizer });
    // Installed servers include the simulated component. Previously, only dashboard validation
    // rejected it, and a manual database edit could open it. Apply the same `requirePipeline` rule
    // before reading keys or opening components.
    for (const piece of [transcriber, synthesizer]) {
      if (piece.id === SIMULATED_PIECE && deps.simulatedPieces !== true) {
        const kind = piece === transcriber ? "transcriber" : "synthesizer";
        return refuse("pipeline_piece_test_only", `the simulated ${kind} only serves tests`, { kind, id: piece.id });
      }
    }
    // OpenAI transcription uses the OpenAI Realtime engine key through `keySetting` (slice 6).
    const transcriberKey = transcriber.keyless ? "" : await readKey(transcriberKeySettingOf(transcriber));
    if (transcriberKey === undefined) return refuse("engine_not_configured", `no usable API key is saved for the transcriber ${transcriber.id}`, { kind: "transcriber", id: transcriber.id, detail: "rejected" });
    const brainKey = await readKey(brainKeySetting(brain.id));
    if (brainKey === undefined) return refuse("engine_not_configured", `no usable API key is saved for the brain ${brain.id}`, { kind: "brain", id: brain.id, detail: "rejected" });
    const synthesizerKey = synthesizer.keyless ? "" : await readKey(synthesizerKeySetting(synthesizer.id));
    if (synthesizerKey === undefined) return refuse("engine_not_configured", `no usable API key is saved for the synthesizer ${synthesizer.id}`, { kind: "synthesizer", id: synthesizer.id, detail: "rejected" });
    // External voice requires both a key and confirmation naming the provider (section 9.1), as
    // when saving the agent (slice 5a). Check per call. If consent was removed after save, refuse
    // before any component opens or sends text. External transcription requires its own
    // confirmation for sending caller audio (slice 6).
    if (transcriber.processingLocation.kind !== "this-server") {
      const consent = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, transcriberConsentSetting(transcriber.id)]);
      if (readConsent(consent?.value) === null) return refuse("pipeline_piece_unconfirmed", `nobody confirmed that the caller's audio goes to ${transcriber.label}`, { kind: "transcriber", id: transcriber.id });
    }
    if (synthesizer.processingLocation.kind !== "this-server") {
      const consent = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, synthesizerConsentSetting(synthesizer.id)]);
      if (readConsent(consent?.value) === null) return refuse("pipeline_piece_unconfirmed", `nobody confirmed that the text of the call goes to ${synthesizer.label}`, { kind: "synthesizer", id: synthesizer.id });
    }
    // Only the saved dashboard catalog supplies price. Decline an unpriced component with or
    // without a cap (3b-2). Otherwise its ledger would have no cost and a cap could not be
    // enforced. Use the same rule as agent save (`pricePipeline`, slice 5a).
    const models = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, brainModelsSetting(brain.id)]);
    const priced = pricePipeline(choice, models?.value, synthesizer);
    if ("unpriced" in priced) {
      const { kind, id, model } = priced.unpriced;
      return refuse("pipeline_piece_unpriced", `the model ${model} of the ${kind} ${id} has no known price`, { kind, id, unpricedModel: model });
    }
    const price = priced.brainPrice;
    const pieces: PipelinePieces = {
      transcriber: { piece: transcriber, apiKey: transcriberKey },
      brain: { piece: brain, apiKey: brainKey, model: choice.model, price },
      synthesizer: { piece: synthesizer, apiKey: synthesizerKey, voiceId: choice.voiceId },
    };
    const endedProblem = "the call ended before the engine connected";
    if (ending) return refuse("engine_not_configured", endedProblem);
    try {
      // Pass the session clock to the engine for turn and startup timings (convention 10). When a
      // component fails, transfer if the segment's agent has a usable destination (same rule as
      // `currentTransferTo`). Prepare transfer audio at startup only if there is a number (slice
      // 3c-2).
      const transferOnFailure = canTransfer && !returned && row.transfer_to_e164 !== null;
      const connecting = engine.connect(config, "", {
        pieces,
        organizationId,
        // Prepare the farewell announcing a transfer only on segments that can transfer. With no
        // destination, the cap uses the other farewell without adding synthesized prompts (slice 4,
        // edge of 3c-2).
        fixedSpeech: transferOnFailure ? [farewellFor("costCeiling", row.language), farewellFor("costCeilingTransfer", row.language)] : [farewellFor("costCeiling", row.language)],
        ceiling: pipelineCeiling,
        clock,
        ...(transferOnFailure && { transferOnFailure }),
      });
      // A session that opens but never becomes active emits usage during close, including speech it
      // synthesized at startup and was billed for, even after call end. Omit a measured-zero entry
      // for a component that never received audio. Once `startLeg` activates the session, its
      // segment charges for usage and this listener stops.
      connecting.then(
        (session) =>
          session.on("pieceUsage", (line) => {
            if (seatedSessions.has(session) || line.costMicrocents === 0) return;
            void chargePiece(row.id, line).catch(logFailure("could not record pipeline piece usage"));
          }),
        () => undefined,
      );
      const opened = await awaitOpening(engine, connecting);
      if (!("voice" in opened)) return opened;
      const { opening } = await connecting;
      return { ...opened, ...(opening && { opening }) };
    } catch (error) {
      if (!(error instanceof PipelineOpenError)) throw error;
      // Keep provider text in the log. Put only the component and code in the timeline and
      // dashboard notice.
      log("error", "a pipeline piece refused to open", { piece: error.piece, pieceId: error.pieceId, reason: error.reason, error: error.message, agentId: row.id });
      for (const line of error.spent) await chargePiece(row.id, line);
      return refuse("engine_refused", `the ${error.piece} ${error.pieceId} refused to open (${error.reason})`, { kind: error.piece, id: error.pieceId, detail: error.reason });
    }
  }

  /**
   * Opens an engine session with the organization's key or returns the reason. Never block a call
   * in `connect` beyond `CONNECT_TIMEOUT_MS`. On answer, a timeout refuses with a tone. On handoff,
   * the original agent stays active. When `row` has `agents.pipeline`, open the pipeline. A null
   * column uses the regular engine.
   */
  async function connectEngine(engineId: string, config: VoiceSessionConfig, row?: AgentRow): Promise<Opened> {
    if (row && usesPipeline(row)) return connectPipeline(row, config);
    const found = deps.engines.get(engineId);
    if (!found) return { reason: "engine_not_configured", problem: `the voice engine "${engineId}" is not installed` };
    // The pipeline is configured through `agents.pipeline` and its components rather than the
    // agent's `engine` (slice 5b-1). A manually stored engine value is refused before opening.
    if (isPipelineEngine(found)) return { reason: "engine_not_configured", problem: "the pipeline engine opens only from the pieces chosen in agents.pipeline" };
    let apiKey = "";
    if (!found.keyless) {
      const stored = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, engineKeySetting(engineId)]);
      if (typeof stored?.value !== "string") return { engine: found, reason: "engine_not_configured", problem: "no API key is saved for this voice engine" };
      try {
        apiKey = decryptSecret(stored.value, deps.secretKey);
      } catch (error) {
        return { engine: found, reason: "engine_not_configured", problem: `the saved API key cannot be read (${messageOf(error)})` };
      }
    }
    const endedProblem = "the call ended before the engine connected";
    if (ending) return { engine: found, reason: "engine_not_configured", problem: endedProblem };
    return awaitOpening(found, found.connect(config, apiKey));
  }

  /**
   * Races engine opening against time limit and call end. `PipelineOpenError` propagates to the
   * pipeline caller, which records any costs incurred during the attempt.
   */
  async function awaitOpening(found: VoiceEngine, connecting: Promise<VoiceSession>): Promise<Opened> {
    const endedProblem = "the call ended before the engine connected";
    let cancelDeadline: () => void = () => undefined;
    const deadline = new Promise<never>((_, reject) => {
      cancelDeadline = schedule(() => reject(new EngineTimeoutError(`the provider did not answer in ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
    });
    // Include call end in the opening race so caller hang-up releases the channel immediately, even
    // while finalization waits for tool work such as handoff.
    let stopWatchingEnd: () => void = () => undefined;
    const callGone = new Promise<never>((_, reject) => {
      const onEnd = (): void => reject(new CallEndedError(endedProblem));
      callEnded.signal.addEventListener("abort", onEnd, { once: true });
      stopWatchingEnd = () => callEnded.signal.removeEventListener("abort", onEnd);
    });
    try {
      return { engine: found, voice: await Promise.race([connecting, deadline, callGone]) };
    } catch (error) {
      if (error instanceof EngineTimeoutError || error instanceof CallEndedError) {
        // A session that opens after the timeout or call end will never be activated.
        connecting.then((late) => late.close(), () => undefined);
        if (error instanceof CallEndedError) return { engine: found, reason: "engine_not_configured", problem: endedProblem };
        return { engine: found, reason: "engine_not_responding", problem: `the voice provider did not answer (${messageOf(error)})` };
      }
      if (error instanceof PipelineOpenError) throw error;
      // The key exists but the provider rejected the session (invalid key, no credit, or account
      // limit) or the network could not reach it (DNS or outbound firewall). `problem` carries the
      // reason.
      return { engine: found, reason: "engine_refused", problem: `the voice provider refused the session or could not be reached (${messageOf(error)})` };
    } finally {
      cancelDeadline();
      stopWatchingEnd();
    }
  }

  /**
   * Makes this agent current and attaches its events. Do not await in this step. Handlers must be
   * in place before its first emission on the next cycle.
   */
  function startLeg(row: AgentRow, legEngine: VoiceEngine, session: VoiceSession, enabled: Map<string, Tool>, baseInstructions: string, analyst?: LegAnalyst): Leg {
    seatedSessions.add(session);
    // A guard-closed turn with no open marker uses this segment's engine and its marker source.
    const guardTurn = { engine: legEngine.id, source: legEngine.callerTurnSource };
    const silenceGuard = createSilenceGuard({
      clock,
      schedule,
      // Guard prompts use the segment agent's language, including after handoff.
      language: row.language,
      // Exclude a forced response or repeat prompt from latency measurements and count the turn in
      // `guardTurns`. A `false` result means the engine did nothing because the provider already
      // closed the turn and is responding slowly. Keep that turn open for normal measurement.
      closeCallerTurn: () => {
        if (session.closeCallerTurn() !== false) latency.guardActed(guardTurn);
      },
      // `wrapUp` and `finish` stop the silence guard and prevent further callbacks.
      say: (text) => {
        latency.guardActed(guardTurn);
        session.say(text);
      },
      answering: () => session.answering?.() === true,
      acted: (report) => {
        // Reset the caller-speech fact at the same instant as `caller_unanswered`. Measure only
        // speech after the latest prompt.
        if (report.action === "asked_to_repeat") callerSpokeAfterAsk = false;
        void event("caller_unanswered", report).catch(logFailure("could not record an unanswered caller"));
      },
    });
    // Agent flag (decision B). When disabled, there is no idle guard, so each `idle?.` below has no
    // effect.
    const idle = row.caller_idle_guard === false ? undefined : createCallerIdleGuard({
      clock,
      schedule,
      language: row.language,
      // `wrapUp`, `finish`, and handoff away from the segment stop its idle guard permanently.
      say: (text) => session.say(text),
      end: (farewell) => wrapUp(farewell, { status: "completed", endReason: CALLER_SILENT }),
      acted: (report) => void event("caller_idle", report).catch(logFailure("could not record a silent caller")),
      silenceArmed: () => silenceGuard.armed(),
    });
    const self: Leg = {
      agent: row,
      baseInstructions,
      engine: legEngine,
      voice: session,
      enabled,
      guard: silenceGuard,
      idle,
      context: contextFor(row.id, row.language, session, enabled),
      usage: emptyUsage(),
      costCents: 0,
      transcriber: { usage: emptyUsage(), costCents: 0 },
      side: { usage: emptyUsage(), costCents: 0 },
      ...(analyst && { analyst }),
      guided: new Set(),
      toolsInFlight: new Map(),
    };
    // A replaced agent session was closed at handoff. Ignore any later outputs.
    const current = (): boolean => leg === self;
    // Each session starts with zero played audio. The receiving agent does not count earlier
    // speech.
    const spokenAtStart = transport.playedMs?.() ?? 0;
    session.on("callerActivity", (signal) => {
      if (!current()) return;
      // Record whether the caller spoke before the silence guard filters audible response overlap.
      // A caller saying goodbye over the repeat prompt still spoke. Speech start without text
      // (`words: false`) does not count.
      if (signal.words && callerSpokeAfterAsk === false) callerSpokeAfterAsk = true;
      silenceGuard.callerActivity(signal);
      // Any caller sound indicates the caller is still on the line, even with no words or over
      // agent speech.
      idle?.callerActivity();
    });
    // Turn latency marker. A tool running in any segment can be the webhook measured during this
    // turn.
    session.on("callerTurnEnded", (signal) => {
      if (!current()) return;
      latency.callerTurnEnded(legEngine.id, signal.source, toolsRunning.size > 0);
      // Provider VAD speech end (OpenAI `speech_stopped`) lets the silence guard proceed
      // (DESA-586).
      if (signal.source === "vad") silenceGuard.callerSpeechStopped();
    });
    session.on("audio", (pcm) => {
      if (!current()) return;
      silenceGuard.agentAudio(pcm.length / PCM16_8K_BYTES_PER_MS);
      idle?.agentAudio(pcm.length / PCM16_8K_BYTES_PER_MS);
      if (ending) return;
      transport.sendAudio(pcm);
      // Measure latency to transport delivery rather than to engine emission.
      latency.agentAudioDelivered();
      recorder?.agent(pcm);
    });
    session.on("interrupted", () => {
      if (!current()) return;
      silenceGuard.agentInterrupted();
      idle?.agentInterrupted();
      latency.interrupted();
      // Before clearing playback, tell the engine to trim unheard speech from its conversation
      // history.
      const spoken = transport.playedMs?.();
      if (spoken !== undefined) session.played?.(spoken - spokenAtStart);
      transport.clearAudio();
      recorder?.clear();
    });
    session.on("transcript", (turn) => {
      // After handoff, attribute agent speech to the speaker.
      const payload = turn.speaker === "agent" && handoffs > 0 ? { text: turn.text, agentId: row.id } : { text: turn.text };
      const recorded = recordEventWithId(q, callId, turn.speaker === "user" ? "transcript_user" : "transcript_agent", payload, clock.now());
      recorded.catch(logFailure("could not record a transcript"));
      if (turn.text.trim() !== "") rememberTurn({ speaker: turn.speaker === "user" ? "user" : "agent", text: turn.text });
      if (turn.speaker === "agent") {
        lastAgentText = turn.text;
        if (deliveredGuidance.length > 0) watchLeak(row.id, turn.text);
        return;
      }
      if (turn.text.trim() !== "") callerTurnCount += 1;
      // Run the current segment analyst alongside the conversation without blocking it.
      if (self.analyst && current() && !ending && turn.text.trim() !== "") askAnalyst();
      // With the filter off, only record speech. With it on, make its background request without
      // blocking speech.
      if (!filter || ending || turn.text.trim() === "") return;
      const reading: Promise<void> = readCallerSpeech(self, filter, turn.text, recorded)
        .catch(logFailure("could not record the reading of a caller turn"))
        .finally(() => readingsRunning.delete(reading));
      readingsRunning.add(reading);
    });
    // Record the discarded vocabulary echo without text because it is the agent's own word list.
    // Without text, this event is outside erasure and retention.
    session.on("transcriptDiscarded", (discarded) => {
      event("transcript_discarded", { reason: discarded.reason, words: discarded.words }).catch(logFailure("could not record a discarded transcript"));
    });
    session.on("toolCall", (toolCall) => {
      // While any tool runs, including an approval wait, the silence guard stays inactive.
      silenceGuard.toolStarted();
      idle?.toolStarted();
      if (current()) latency.toolStarted();
      const running: Promise<void> = handleToolCall(self, toolCall).finally(() => {
        toolsRunning.delete(running);
        silenceGuard.toolFinished();
        idle?.toolFinished();
      });
      toolsRunning.add(running);
    });
    // When the provider cancels active calls, discard their results. Tools observing `signal` can
    // stop. Effects already committed remain, and the normal `tool_result` records what ran.
    session.on("toolCallCancelled", (ids) => {
      for (const id of ids) {
        const inFlight = self.toolsInFlight.get(id);
        if (!inFlight || inFlight.cancelled) continue;
        inFlight.cancelled = true;
        inFlight.abort.abort();
        if (current()) event("tool_cancelled", { name: inFlight.name }).catch(logFailure("could not record a tool cancellation"));
      }
    });
    // Include the final usage report from a replaced session in that session's segment.
    session.on("usage", (increment) => void meter(self, increment).catch(logFailure("could not record usage")));
    // A separate model requested by the engine (such as OpenAI Realtime transcription) gets its own
    // ledger row in the same segment.
    session.on("sideUsage", (line) => void meter(self, line.usage, undefined, line).catch(logFailure("could not record side usage")));
    // The engine resumed the provider connection without closing its session. Record the event
    // only.
    session.on("resumed", () => {
      if (!current()) return;
      event("engine_resumed", { engine: legEngine.id }).catch(logFailure("could not record the engine resumption"));
    });
    // An `error` alone is not fatal. Retain it to explain a later `closed`.
    session.on("error", (error) => {
      self.lastError = error;
      if (!(error instanceof PipelinePieceError)) return void log("error", "voice engine error", { error: error.message, agentId: row.id });
      // For a pipeline component, keep provider text in the log. Nonterminal errors such as a
      // failed brain request or a transcription warning go to the dashboard as codes while the
      // conversation continues.
      log("error", "pipeline piece error", { piece: error.piece, pieceId: error.pieceId, reason: error.reason, fatal: error.fatal, error: error.message, agentId: row.id });
      if (error.fatal || !current() || ending) return;
      const payload = { piece: error.piece, pieceId: error.pieceId, detail: error.reason, ...(handoffs > 0 && { agentId: row.id }) };
      void event("pipeline_turn_failed", payload).catch(logFailure("could not record a pipeline turn failure"));
    });
    // Record each pipeline component's cost in its own segment, including usage after `closed` from
    // cancellation at hang-up or after handoff.
    session.on("pieceUsage", (line) => void chargePiece(row.id, line).catch(logFailure("could not record pipeline piece usage")));
    // Pipeline turn latency (3.5, slice 3c-1) has one numeric event for each turn that gets an
    // answer.
    session.on("pipelineTurnLatency", (turn) => {
      if (!current() || ending) return;
      const payload = {
        endpointMs: turn.endpointMs,
        brainFirstTextMs: turn.brainFirstTextMs,
        voiceFirstAudioMs: turn.voiceFirstAudioMs,
        totalMs: turn.totalMs,
        endFromArrival: turn.endFromArrival,
        tool: turn.tool,
        ...(handoffs > 0 && { agentId: row.id }),
      };
      void event("pipeline_turn_latency", payload).catch(logFailure("could not record a pipeline turn latency"));
    });
    session.on("closed", (reason) => {
      // Engine closure during transfer is intentional. Ignore any later event from it that would
      // otherwise end the call.
      if (reason === "client" || !current() || transferring) return;
      // The simulated engine has reached the end of its scenario.
      if (reason === "ended") return void finish({ status: "completed", endReason: "script_finished" });
      // Mid-call engine failure records an event, notifies the dashboard, and gives the caller a
      // tone before transferring if possible.
      const error = self.lastError?.message ?? `the voice engine closed the session (${reason})`;
      const transferTo = currentTransferTo();
      const fallen = self.lastError instanceof PipelinePieceError && self.lastError.fatal ? self.lastError : undefined;
      if (fallen) {
        // The pipeline has already played the prepared failure or transfer prompt, so record only
        // its codes in the timeline.
        const piece: PieceRefusal = { kind: fallen.piece, id: fallen.pieceId, detail: fallen.reason };
        return void finish({
          status: transferTo ? "transferred" : "failed",
          endReason: "engine_failed",
          transferTo: transferTo ?? undefined,
          tone: true,
          events: [["engine_failed", pieceFailurePayload(piece)], ...(transferTo ? [["transfer_started", { to: transferTo, reason: "engine_failed" }] satisfies [CallEventKind, object]] : [])],
          notice: `${PIECE_NAMES[fallen.piece].replace(/^./, (letter) => letter.toUpperCase())} (${fallen.pieceId}) failed during a call for ${row.name}: ${fallen.reason}. ${transferTo ? "The caller heard the transfer announcement." : "The caller heard the failure announcement."} ${transferTo ? `The call was transferred to ${transferTo}.` : canTransfer ? "The call ended because the agent has no transfer number." : "The call ended because this channel does not support transfers."} Check the provider account and API key under Settings → Artificial intelligence.`,
        });
      }
      void finish({
        status: transferTo ? "transferred" : "failed",
        endReason: "engine_failed",
        transferTo: transferTo ?? undefined,
        tone: true,
        events: [["engine_failed", { engine: legEngine.id, error }], ...(transferTo ? [["transfer_started", { to: transferTo, reason: "engine_failed" }] satisfies [CallEventKind, object]] : [])],
        notice: `The ${legEngine.label} voice engine dropped during a call for ${row.name}: ${error}. ${transferTo ? `The call was transferred to ${transferTo}.` : canTransfer ? "The call ended because the agent has no transfer number." : "The call ended because this channel does not support transfers."} Check the API key and provider status under Settings → Artificial intelligence.`,
      });
    });
    leg = self;
    legs.push(self);
    agent = row;
    voice = session;
    guard = silenceGuard;
    idleGuard = idle;
    return self;
  }

  /**
   * Hands the call to another agent (13/11 design, section 4.2). Open the target session before
   * closing the current one. On failure keep the current agent and return `ok: false`. On success
   * activate it, close the previous session, attribute that session's last usage to its own
   * segment, and send audio to the new one. The transport, recording, and `calls` row stay in
   * place. Use the lowest cost and duration limits across the call's agents and measure duration
   * from answer.
   */
  async function handOff(fromSession: VoiceSession, target: HandoffTarget, input: { reason: string; summary: string }): Promise<HandoffOutcome> {
    const from = leg;
    if (ending || wrappingUp || !from || from.voice !== fromSession) return { ok: false, problem: "closing" };
    if (handingOff) return { ok: false, problem: "busy" };
    if (handoffs >= MAX_AGENT_HANDOFFS_PER_CALL) return { ok: false, problem: "limit" };
    handingOff = true;
    try {
      // Resolve the target through the call's `withOrg`. An agent in another organization is not
      // found.
      const next = await q.one<AgentRow>(`select ${AGENT_COLUMNS} from agents where id = $1`, [target.id]);
      if (!next) return { ok: false, problem: "unavailable", detail: "the target agent was not found in this organization" };
      const targets = await targetsOf(next);
      const enabled = await toolsFor(next.tools, targets);
      // The 1 500-character cap covers the full block, including reason and summary. Recalculate
      // truncation from the memory read at call start so earlier handoffs do not progressively
      // shrink it.
      const handoff = { fromName: from.agent.name, reason: input.reason, summary: input.summary };
      const lead = handoffItems(handoff);
      const fitted = memory && fitCallerMemory(memory.notes, memory.followUps, lead);
      const instructions = composeInstructions(next.instructions, targets, handoff, fitted?.items ?? []);
      // The new segment uses its own agent's analyst, when configured. The previous segment's
      // analyst is not reused.
      const nextAnalyst = await openAnalyst(next);
      // Read the new component's key before switching. After the switch, do not wait for the
      // component.
      const nextPiece = await choosePiece(next);
      // The simulator uses a simulated engine for every segment, including the target. It makes no
      // paid provider request and uses no organization key.
      const opened = await connectEngine(overrides?.engineId ?? next.engine, sessionConfig(next, instructions, handoffGreetingFor(next.language), enabled), next);
      if (!("voice" in opened) && ending) return { ok: false, problem: "closing" };
      if (!("voice" in opened)) {
        log("error", "the next agent's session did not open; the current agent stays on the line", { to: next.id, reason: opened.reason, error: opened.problem });
        return { ok: false, problem: "unavailable", detail: opened.problem };
      }
      if (ending || wrappingUp) {
        await opened.voice.close();
        return { ok: false, problem: "closing" };
      }
      // Do not wait between here and the switch. New session events start on the next cycle.
      handoffs += 1;
      // Attribute usage to the segment engine that actually ran. The agent may be edited later and
      // a simulator forces its own engine even at handoff. Costs uses this value to aggregate
      // minutes per engine.
      const recorded = event("agent_handoff", {
        from: { id: from.agent.id, name: from.agent.name },
        to: { id: next.id, name: next.name },
        engine: opened.engine.id,
        reason: input.reason,
        summary: input.summary,
      });
      // Record what memory the target model received as IDs and full block size. Exclude the text,
      // including when there was no room for any memory.
      const loaded = memory
        ? event("memory_loaded", {
            noteIds: fitted?.noteIds ?? [],
            followUpIds: fitted?.followUpIds ?? [],
            chars: fitted?.chars ?? rememberedBlock(lead).length,
          })
        : undefined;
      const nextLeg = startLeg(next, opened.engine, opened.voice, enabled, next.instructions, nextAnalyst.analyst);
      // Reuse the current component only if the new one has the same startup settings. Otherwise
      // remove the old one and start opening the new one without delaying handoff.
      const leaving = seatPiece(nextLeg, from, nextPiece);
      const analystProblem = nextAnalyst.problem ? analystProblemEvent(next.id, nextAnalyst.problem) : undefined;
      from.guard.stop();
      from.idle?.stop();
      visited.push(next);
      if (next.max_call_seconds < durationLimitSeconds) {
        durationLimitSeconds = next.max_call_seconds;
        scheduleDuration();
      }
      // Closing the old session emits its final usage, attributed to its own segment.
      await from.voice.close();
      // A removed component emits final usage during close to its own segment.
      await leaving;
      await recorded;
      await loaded;
      await analystProblem;
      // A new agent's cap may be below what the call has already spent. Enforce it immediately
      // without waiting for more usage.
      const reached = reachCeiling(callCents());
      if (reached) await recordCeiling(callCents(), reached);
      return { ok: true };
    } finally {
      handingOff = false;
    }
  }

  /**
   * Read `calls.decision_model` and open the filter. If enabled but opening fails, return the
   * reason.
   */
  async function openFilter(): Promise<{ failure: "model_not_installed" | "key_missing" | "key_unreadable"; model: string } | undefined> {
    const stored = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, DECISION_MODEL_SETTING]);
    const chosen = decisionModelOf(stored?.value);
    if (chosen === undefined) return undefined;
    const modelId = overrides?.engineId ? "simulated" : chosen;
    const model = deps.decisionModels?.get(modelId);
    if (!model) return { failure: "model_not_installed", model: modelId };
    if (model.keyless) return void (filter = { model, apiKey: "" });
    const key = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, decisionModelKeySetting(model.id)]);
    if (typeof key?.value !== "string") return { failure: "key_missing", model: model.id };
    try {
      filter = { model, apiKey: decryptSecret(key.value, deps.secretKey) };
    } catch {
      // Write only the decryption error code to the timeline.
      return { failure: "key_unreadable", model: model.id };
    }
    return undefined;
  }

  /** Explains why a transcription component was skipped, using key check codes or `closed`. */
  type TranscriberFailure = Exclude<KeyCheckResult, "accepted" | "not_needed"> | "closed" | "unconfirmed";

  /**
   * If a segment's component is unavailable, the call continues. After handoff, attribute its event
   * to the segment agent as for `transcript_agent`.
   */
  function transcriberFailed(owner: Leg, transcriberId: string, reason: TranscriberFailure, detail: string): void {
    // Keep provider text in the operator log. Write only the code to the timeline.
    log("error", "the transcriber is out of this call; the call goes on without it", { transcriber: transcriberId, reason, error: detail, agentId: owner.agent.id });
    const payload = handoffs > 0 ? { transcriber: transcriberId, reason, agentId: owner.agent.id } : { transcriber: transcriberId, reason };
    if (!ending) void event("transcriber_failed", payload).catch(logFailure("could not record a transcriber failure"));
  }

  /**
   * Resolve the component requested by the segment agent. Only simulation asks for one so far.
   * `CallSessionInput.transcriberId` covers every segment, like the simulated engine. The agent
   * setting from slice 4 will be read here. With no request, read no database settings.
   */
  async function choosePiece(row: AgentRow): Promise<PieceChoice | undefined> {
    const transcriberId = input.transcriberId;
    if (transcriberId === undefined) return undefined;
    const transcriber = deps.transcribers?.get(transcriberId);
    if (!transcriber) {
      log("error", "the call asks for a transcriber that is not installed; going on without it", { transcriber: transcriberId, agentId: row.id });
      return undefined;
    }
    const config = { language: row.language, vocabulary: row.vocabulary.slice(0, transcriber.maxVocabulary) };
    // External transcription sends caller audio to a provider. Require section 9.1 confirmation as
    // in `connectPipeline`. Without it, continue without the component.
    if (transcriber.processingLocation.kind !== "this-server") {
      const consent = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, transcriberConsentSetting(transcriber.id)]);
      if (readConsent(consent?.value) === null) return { rejected: transcriber.id, reason: "unconfirmed", detail: `nobody confirmed that the caller's audio goes to ${transcriber.label}` };
    }
    if (transcriber.keyless) return { transcriber, apiKey: "", config };
    const stored = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, transcriberKeySettingOf(transcriber)]);
    try {
      if (typeof stored?.value !== "string") throw new Error("no API key is saved for this transcriber");
      return { transcriber, apiKey: decryptSecret(stored.value, deps.secretKey), config };
    } catch (error) {
      // A missing or unreadable key keeps the component closed and shows a key rejection in the
      // timeline.
      return { rejected: transcriber.id, reason: "rejected", detail: messageOf(error) };
    }
  }

  const sameOpening = (piece: LegPiece, choice: { transcriber: StreamingTranscriber; config: LegPiece["config"] }): boolean =>
    piece.transcriber.id === choice.transcriber.id &&
    piece.config.language === choice.config.language &&
    piece.config.vocabulary.length === choice.config.vocabulary.length &&
    piece.config.vocabulary.every((term, index) => term === choice.config.vocabulary[index]);

  /** Remove and close the segment component, or arrange to close it as soon as it finishes opening. */
  function closePiece(owner: Leg): Promise<void> {
    const piece = owner.piece;
    owner.piece = undefined;
    if (!piece) return Promise.resolve();
    piece.gone = true;
    return piece.session?.close() ?? Promise.resolve();
  }

  /**
   * Assigns the component to the new segment (design #198, component ownership by segment). Reuse
   * the connection if the component and startup settings match, and count subsequent usage for the
   * new segment. Otherwise start opening the new one without waiting and return the close operation
   * for the previous one.
   */
  function seatPiece(next: Leg, from: Leg | undefined, choice: PieceChoice | undefined): Promise<void> {
    const old = from?.piece;
    if (from && old && choice && "transcriber" in choice && !old.gone && sameOpening(old, choice)) {
      from.piece = undefined;
      old.owner = next;
      next.piece = old;
      return Promise.resolve();
    }
    const leaving = from ? closePiece(from) : Promise.resolve();
    if (choice && "rejected" in choice) transcriberFailed(next, choice.rejected, choice.reason, choice.detail);
    else if (choice) {
      const piece: LegPiece = { transcriber: choice.transcriber, config: choice.config, owner: next, gone: false };
      next.piece = piece;
      void openTranscription(piece, choice.apiKey).catch(logFailure("could not open the transcriber"));
    }
    return leaving;
  }

  /**
   * Open streaming transcription alongside the engine. Caller audio continues to reach the engine
   * without delay and starts reaching the component once it opens. If it cannot open or later
   * fails, continue and record the reason in the timeline.
   */
  async function openTranscription(piece: LegPiece, apiKey: string): Promise<void> {
    const { transcriber } = piece;
    const connecting = transcriber.connect(piece.config, apiKey);
    let cancelDeadline: () => void = () => undefined;
    const deadline = new Promise<never>((_, reject) => {
      cancelDeadline = schedule(() => reject(new EngineTimeoutError(`the transcriber did not answer in ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
    });
    let opened: StreamingTranscription;
    try {
      opened = await Promise.race([connecting, deadline]);
    } catch (error) {
      if (error instanceof EngineTimeoutError) connecting.then((late) => late.close(), () => undefined);
      const reason = error instanceof TranscriberOpenError ? error.result : error instanceof EngineTimeoutError ? "unreachable" : "unexpected_response";
      if (piece.owner.piece === piece) piece.owner.piece = undefined;
      // A removed component cannot add a timeline entry because its segment is over.
      if (piece.gone) return void log("error", "a transcriber that already left the line did not open", { transcriber: transcriber.id, error: messageOf(error) });
      piece.gone = true;
      return transcriberFailed(piece.owner, transcriber.id, reason, messageOf(error));
    } finally {
      cancelDeadline();
    }
    // A component that opens after hang-up, a farewell, or a later handoff is never activated.
    if (piece.gone || ending || wrappingUp) return void (await opened.close());
    /** Use only events from the active segment component. */
    const current = (): boolean => !piece.gone && leg?.piece === piece;
    let lastText = "";
    opened.on("piece", (said) => {
      if (!current() || !leg) return;
      // Each partial transcript with new text signals caller speech to the current silence guard,
      // including with engines that emit transcript only after the turn.
      if (said.text.trim() !== "" && said.text !== lastText) leg.guard.callerActivity({ words: true });
      lastText = said.final ? "" : said.text;
    });
    // Count a removed component's final usage in its own segment.
    opened.on("usage", (increment) => void meter(piece.owner, increment, transcriber).catch(logFailure("could not record transcriber usage")));
    opened.on("error", (error) => log("error", "transcriber error", { transcriber: transcriber.id, error: error.message }));
    opened.on("closed", (reason) => {
      if (reason === "client" || piece.gone) return;
      piece.gone = true;
      if (piece.owner.piece === piece) piece.owner.piece = undefined;
      transcriberFailed(piece.owner, transcriber.id, "closed", reason);
    });
    piece.session = opened;
  }

  async function run(): Promise<void> {
    const first = (await q.one<AgentRow>(`select ${AGENT_COLUMNS} from agents where id = $1`, [agentId])) ?? undefined;
    agent = first;
    const call = await q.one<{ direction: "inbound" | "outbound"; from_e164: string | null; to_e164: string | null; call_back_of: string | null }>(
      "select direction, from_e164, to_e164, call_back_of from calls where id = $1",
      [callId],
    );
    if (!first || !call) throw new Error(`Agent ${agentId} or call ${callId} not found in organization ${organizationId}`);
    visited.push(first);

    await event("call_started", { direction: call.direction, from: call.from_e164, to: call.to_e164, agentId, ...input.started });
    transport.onHangup(() => void finish({ status: "completed", endReason: "caller_hangup", callerGone: true, openTurn: openTurnNow(), callerSpokeAfterAsk }));

    const engineId = overrides?.engineId ?? first.engine;
    const notice = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, RECORDING_NOTICE_SETTING]);
    // Without nonblank operator text, play the default recording notice.
    const recordingNotice = recordingNoticeOf(notice?.value, first.language);
    // Recording is off by default (record 0016) and enabled per organization. Read once before the
    // call; a setting change does not affect a call already in progress.
    const recording = deps.recordingsDir ? await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, CALL_RECORDING_SETTING]) : null;
    // Open the file before the engine. Nothing can wait once the engine connects (see below).
    if (deps.recordingsDir && callRecordingOf(recording?.value)) await openRecording(deps.recordingsDir);
    resolveRecordingDecided();

    const targets = await targetsOf(first);
    const enabled = await toolsFor(overrides?.tools ?? first.tools, targets);
    // Dropped-call callback (design 2026-11-16-follow-up-da-ligacao-que-caiu, section 3.6). Add a
    // fixed line in the agent's language to its instructions. Do not copy previous conversation
    // text into it.
    const ownInstructions = overrides?.instructions ?? first.instructions;
    const baseInstructions =
      call.call_back_of !== null && !ownInstructions.startsWith(SIMULATED_PREFIX) ? `${ownInstructions}\n\n${callBackInstruction(first.language)}` : ownInstructions;
    // Caller memory (record 0020, item 4) requires the organization setting in either direction.
    // Read once before the engine, like recording. With it off, skip the read and leave
    // instructions byte for byte. Skip it in the simulator because a prepended memory block would
    // break the JSON script. Memory never changes the already selected tools or handoff
    // destinations.
    if (!baseInstructions.startsWith(SIMULATED_PREFIX)) {
      const memoryKey = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, CALLER_MEMORY_AGENT_SETTING]);
      if (callerMemoryAgentOf(memoryKey?.value)) memory = await loadCallerMemory(q, { callId, now: clock.now() });
    }

    // The speech filter requires `calls.decision_model`. Without it, only read the setting. Make no
    // request and keep the original timeline byte for byte. If enabled for a simulated call, ask
    // the simulated model without provider cost.
    const filterProblem = await openFilter();
    // Agent analyst (R6, slice 3) requires `agents.analyst_id`. If absent, do not read anything
    // besides the agent column, send a request, or change the timeline.
    const firstAnalyst = await openAnalyst(first);
    // Resolve the first segment's streaming transcription component if the call requested one.
    // Without a request, run no queries here.
    const firstPiece = await choosePiece(first);

    // If the key is missing or invalid, refuse with a timeline event, a dashboard notice, and a
    // caller tone.
    const opened = await connectEngine(
      engineId,
      sessionConfig(
        first,
        composeInstructions(baseInstructions, targets, undefined, memory?.items),
        // Engines speak their opening on connect, so prepend the recording notice to the greeting.
        // As observed in DeskcommCRM, on an inbound call our agent speaks first. On an outbound
        // call the recipient says hello and the agent responds. Skip the outbound greeting and
        // speak the notice via `say` as soon as the recipient answers.
        call.direction === "inbound" ? inboundOpening(recordingNotice, first.greeting) : undefined,
        enabled,
      ),
      first,
    );
    if (ending) {
      if ("voice" in opened) await opened.voice.close();
      return;
    }
    if (!("voice" in opened)) {
      const label = opened.engine?.label ?? engineId;
      const { reason, problem } = opened;
      return finish({
        status: "refused",
        endReason: reason,
        tone: true,
        events: [["call_refused", refusalPayload(opened, engineId)]],
        notice: usesPipeline(first)
          ? pipelineRefusalNotice(first.name, opened.piece, reason)
          : reason === "engine_not_responding"
            ? `A call for ${first.name} was refused because the ${label} provider did not respond: ${problem}. The caller heard a failure tone. Check the provider’s status and place a test call.`
            : reason === "engine_refused"
              ? `A call for ${first.name} was refused because the ${label} provider rejected the session or could not be reached: ${problem}. The caller heard a failure tone. Check your provider balance and limits and the API key under Settings → Artificial intelligence. If the error is network-related, verify that the VPS can reach the provider. Then place a test call.`
              : opened.engine
                ? `A call was refused because the ${label} voice engine for ${first.name} is not ready: ${problem}. Set or correct the API key under Settings → Artificial intelligence and place a test call.`
                : // If this installation does not have the selected engine, there is no key to add. The agent needs a different engine.
                  `A call was refused because the ${label} engine for ${first.name} is unavailable on this installation: ${problem}. Choose another voice engine in the agent’s settings and place a test call.`,
      });
    }

    // Do not wait before the end of this block. The engine starts emitting next cycle and handlers
    // and initial events must already be queued.
    const session = opened.voice;
    // Engine that answered the call. Use `pipeline` for pipeline calls, otherwise the agent's
    // engine.
    const answeredEngine = usesPipeline(first) ? opened.engine.id : engineId;
    const firstLeg = startLeg(first, opened.engine, session, enabled, baseInstructions, firstAnalyst.analyst);
    // Deliver caller audio to the agent currently handling the call.
    transport.onAudio((pcm) => {
      recorder?.caller(pcm);
      // While a transfer is dialing, the closed engine and transcription component receive no
      // audio.
      if (ending || wrappingUp || transferring) return;
      // Send the chunk to the engine first without waiting, then to the component.
      voice?.sendAudio(pcm);
      // Use only the open component for the active segment.
      leg?.piece?.session?.sendAudio(pcm);
    });
    void seatPiece(firstLeg, undefined, firstPiece);
    const answered = [
      // The IVR has already answered and recorded `answered_at` (`ivr-session.ts`). Duration
      // includes time in the IVR menu. Without IVR, `answered_at` is empty and is set now.
      q.exec("update calls set status = 'in_progress', answered_at = coalesce(answered_at, $2), engine = $3 where id = $1", [callId, clock.now(), answeredEngine]),
      // Record the pipeline startup timing (slice 3c-1) once per call in its answer event.
      event("call_answered", { engine: answeredEngine, ...("opening" in opened && opened.opening && { opening: opened.opening }) }),
      event("recording_notice", { text: recordingNotice }),
      // Keep only IDs and size. `call_events` are not purged by memory retention.
      ...(memory ? [event("memory_loaded", { noteIds: memory.noteIds, followUpIds: memory.followUpIds, chars: memory.chars })] : []),
      // If the enabled filter failed to open, log the reason in the timeline and continue without
      // it.
      ...(filterProblem ? [event("caller_speech_read", { onTime: false, failure: filterProblem.failure, model: filterProblem.model })] : []),
      // If the enabled analyst failed to open, record the reason in the timeline and continue the
      // segment without it.
      ...(firstAnalyst.problem ? [analystProblemEvent(first.id, firstAnalyst.problem)] : []),
    ];
    if (call.direction !== "inbound") {
      latency.notAnswer();
      session.say(recordingNotice);
    }
    answeredAt = clock.now();
    durationLimitSeconds = first.max_call_seconds;
    scheduleDuration();
    await Promise.all(answered);
  }

  run().catch((error: unknown) => {
    log("error", "call session failed", { error: messageOf(error) });
    return finish({ status: "failed", endReason: "internal_error", tone: true });
  });

  return {
    organizationId,
    callId,
    done,
    stop: (reason) => void finish({ status: "completed", endReason: reason }),
    stopRecording: (userId, reason) => pauseRecording({ by: "human", userId }, reason),
  };
}

/**
 * Dashboard request to stop recording for a call currently running in this process. Use the
 * dashboard session's organization, and treat a call ID from another organization as missing.
 */
export async function stopRecordingOfLiveCall(
  sessions: Iterable<CallSession>,
  input: { organizationId: string; callId: string; userId: string; reason: string | null },
): Promise<{ recording: RecordingStop } | { code: string; message: string }> {
  const session = [...sessions].find((live) => live.callId === input.callId && live.organizationId === input.organizationId);
  const result = session ? await session.stopRecording(input.userId, input.reason) : "call_ended";
  if (result === "call_ended") return { code: "call_not_live", message: "This call is not in progress in the voice process." };
  return { recording: result };
}
