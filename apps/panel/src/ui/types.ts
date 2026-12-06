// Import types only. The compiler erases them, so no server code reaches the browser.
import type { StoredCallAnalysis } from "@deskvoice/core";
import type { InboundSeen } from "@deskvoice/core/inbound-seen";
import type { EngineVoice, ProcessingLocation } from "@deskvoice/voice-engine";
import type { KeyCheckView } from "../server/engine-key";
import type { HealthLine, HealthStatus } from "../server/health";
export type Role = "owner" | "admin" | "operator";
export interface Me {
  name: string;
  email: string;
  role: Role;
  phone?: string | null;
  whatsapp?: string | null;
  /** Organization name used on the agent page in the default message to callers. */
  organizationName?: string;
  /** Organization language for new agents and menus. English is used when unset. */
  organizationLanguage?: "pt-BR" | "en" | "es" | null;
  /** Whether the account administers the installation (`isInstallationAdmin`, section 3.2 of the R8 design). */
  installationAdmin?: boolean;
}

export interface Agent {
  id: string;
  name: string;
  roleLabel: string | null;
  instructions: string;
  greeting: string | null;
  engine: string;
  voiceId: string | null;
  language: string;
  tools: string[];
  enabled: boolean;
  maxCallSeconds: number;
  costCeilingCents: number;
  transferTo: string | null;
  /** Return the call to the agent when nobody answers a transfer. For agents saved before this field existed, default to `true`. */
  transferReturnsToAgent?: boolean;
  /** "ainda está aí?" when the caller goes quiet. For agents saved before this field existed, default to `true`. */
  callerIdleGuard?: boolean;
  followUpOwnerUserId: string | null;
  /** The caller's typical environment. For agents saved before this field existed, default to `normal`. */
  listeningEnvironment?: ListeningEnvironment;
  /** Names and terms the agent should expect to hear. An empty list means no terms. */
  vocabulary?: string[];
  /** Agents available as handoff targets (`transfer_to_agent`). Empty by default. */
  agentHandoffTargets?: string[];
  /**
   * What happens after a dropped call. The database accepts four modes and the panel offers `off`, `task`,
   * and `whatsapp`. For agents saved before this field existed, default to `off`.
   */
  dropFollowUp?: DropFollowUp;
  /** WhatsApp message to the caller. Null means use the default. */
  dropFollowUpMessage?: string | null;
  /** O analista ao vivo do agente (R6); nulo é "Nenhum", o de fábrica. */
  analystId?: string | null;
}

/** An analyst objection. Events store `key`. The operator supplies its label and guidance. */
export interface AnalystObjection {
  key: string;
  label: string;
  guidance: string;
}

/** The live analyst from `/analysts` (design R6, section 3.1). */
export interface Analyst {
  id: string;
  name: string;
  decisionModel: string;
  temperature: boolean;
  objections: AnalystObjection[];
  providerConfirmedBy: string | null;
  /** Current name of the person who confirmed sending data to the provider, or null if they left the team. */
  providerConfirmedByName: string | null;
  providerConfirmedAt: string | null;
}

export type ListeningEnvironment = "normal" | "noisy";
export type DropFollowUp = "off" | "task" | "whatsapp" | "call_back";

export type CallStatus = "ringing" | "in_progress" | "transferred" | "completed" | "failed" | "refused";
export interface Call {
  id: string;
  agentId: string | null;
  agentName: string | null;
  direction: "inbound" | "outbound";
  /** Call source: phone line, browser, WhatsApp, or simulation from the Calls page button. */
  channel: "phone" | "web" | "whatsapp" | "simulated";
  from: string | null;
  to: string | null;
  status: CallStatus;
  endReason: string | null;
  engine: string | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  costCents: number;
  summary: string | null;
  /** Business outcome when the conversation was classified. `null` means unclassified. */
  outcome: string | null;
  /** The database returned `numeric` as a string. */
  outcomeConfidence: string | null;
  /** A fala que sustenta o desfecho. */
  outcomeEvidence: string | null;
  /** Score from 0 to 10, summed from the rubric (`scoreOf`). `null` means no analysis. */
  analysisScore: number | null;
  /** Answered by voicemail (decision 0018), with no team member on the line. */
  voicemail: boolean;
  costCeilingCents?: number | null;
}

/** Each Calls row shows ledger entry counts beside the cost, as in the call detail. */
export interface CallListItem extends Call {
  /** Number of call ledger entries without measured costs. A zero total does not imply free usage when this count is nonzero. */
  unmeasuredCount: number;
  /** Number of call ledger entries with estimated costs. A nonzero count means the total includes estimates. */
  estimatedCount: number;
}

/** Only the call detail carries the full analysis. */
export interface CallDetail extends Call {
  /** Read with `storedCallAnalysisSchema`. Return `null` also when the analysis could not be read. */
  analysis: StoredCallAnalysis | null;
  /** An analysis was stored but malformed. Tell the operator instead of rendering the section. */
  analysisUnreadable: boolean;
  /** Retention removed the summary and replaced `calls.summary` with a marker. */
  summaryPurged: boolean;
  /** O conteúdo saiu a pedido do titular (`calls.erased_at`). */
  erased: boolean;
  /** The dropped call when this is its callback (`calls.call_back_of`), or null otherwise. */
  callBackOf: string | null;
  /** Original call start time, or null if it is not visible. */
  callBackOfStartedAt: string | null;
  /** Cost per agent in the order they incurred it. `name: null` means the agent was deleted. Display the list when there is more than one agent. */
  costByAgent: Array<{ agentId: string | null; name: string | null; costCents: number; unmeasuredCount: number; estimatedCount: number }>;
  /**
   * Cost per pipeline component (slice 5c) in transcription, brain, and voice order. Empty for direct-engine
   * calls. `lines: 0` marks a component without a ledger entry, shown as unmeasured rather than zero.
   * `label` is the installed component's name and `model` is the only model it used in the call.
   */
  costByPiece: Array<{ piece: string; id: string | null; label: string | null; model: string | null; costCents: number; lines: number; unmeasuredCount: number; estimatedCount: number }>;
  /** Number of call ledger entries with unmeasured costs, for example when a model has no price or usage could not be measured. A zero total does not imply free usage when this count is nonzero. */
  unmeasuredCount: number;
  /** Number of call ledger entries with estimated costs. A nonzero count means the total includes estimates. */
  estimatedCount: number;
}

/** The call page's "Este número" section (`GET /calls/:id/caller-history`). `phone: null` means the call has no number and the section is hidden. */
export interface CallerHistory {
  phone: string | null;
  callCount: number;
  simulatedCallCount: number;
  calls: Array<{
    id: string;
    startedAt: string;
    agentName: string | null;
    direction: "inbound" | "outbound";
    status: CallStatus;
    outcome: string | null;
    summary: string | null;
    summaryPurged: boolean;
    erased: boolean;
    simulated: boolean;
  }>;
  openFollowUpCount: number;
  simulatedOpenFollowUpCount: number;
  openFollowUps: Array<{ id: string; callId: string | null; title: string; dueAt: string; ownerName: string | null; simulated: boolean }>;
  noteCount: number;
  simulatedNoteCount: number;
  notes: Array<{ id: string; callId: string; text: string; createdAt: string; simulated: boolean }>;
}

export interface CallEvent {
  id: string;
  at: string;
  kind: string;
  payload: Record<string, unknown>;
}

export interface Approval {
  id: string;
  callId: string;
  question: string;
  context: Record<string, unknown>;
  status: "pending" | "approved" | "denied" | "expired";
  defaultOnTimeout: "approved" | "denied";
  expiresAt: string;
  decidedAt: string | null;
  decidedByName: string | null;
  from: string | null;
  agentName: string | null;
}

export interface Trunk {
  id: string;
  name: string;
  host: string;
  username: string | null;
  authMode: "register" | "ip";
  callerId: string | null;
  /** Extra inbound addresses beyond `host`, in both modes. */
  matchExtra: string[];
  /** Outbound destination when different from `host`. `null` uses `host`. */
  outboundHost: string | null;
  /**
   * Addresses the switch accepts for this line, as calculated and stored by voice. The panel displays the
   * saved set without resolving hostnames. Empty when a line has not been applied or was omitted from the
   * configuration.
   */
  inboundAllowed: string[];
  /** Last change to the set, shown when `host` is a hostname. */
  inboundResolvedAt: string | null;
  /**
   * Whether inbound filtering applies to the trunk (R14, contract 11). Only registration trunks that existed
   * before the filter start with it turned off. IP trunks always filter.
   */
  inboundFilter: boolean;
  /**
   * Incoming call addresses as recorded by voice, with the most recent call and count for each address. Only
   * registration trunks record them. The panel shows the last 30 days.
   */
  inboundSeen?: InboundSeen;
  status: string;
  lastCheckAt: string | null;
  lastError: string | null;
  secret: { configured: boolean };
  applied?: boolean;
}

export interface PhoneNumber {
  id: string;
  e164: string;
  trunkId: string;
  agentId: string | null;
  agentName?: string | null;
  /** `ai`: atende o agente. `ivr`: atende o menu por teclas `ivrMenuId`. */
  mode?: "ai" | "ivr";
  ivrMenuId?: string | null;
}

export interface IvrOption {
  digit: string;
  label: string;
  action: "agent" | "transfer" | "hangup";
  agentId: string | null;
  transferTo: string | null;
}

/** Keypad menu as read by API. Include announcement duration only and omit audio. */
export interface IvrMenu {
  id: string;
  name: string;
  language: "pt-BR" | "en" | "es";
  timeoutMs: number;
  maxAttempts: number;
  onNoChoice: "person" | "hangup";
  promptAudioMs: number | null;
  updatedAt: string;
  options: IvrOption[];
}

export type KeyCheck = KeyCheckView;
export type KeyCheckResult = KeyCheckView["result"];

export interface Engine {
  id: string;
  label: string;
  /** The provider that processes audio. */
  provider: string;
  processingLocation: ProcessingLocation;
  requiresKey: boolean;
  /** The engine supports a custom classification endpoint and model for an OpenAI-compatible provider. */
  classifyTarget: boolean;
  /** Saved classification endpoint, or `null` for the engine default. */
  baseUrl: string | null;
  /** Saved classification model, or `null` for the engine default. */
  classifyModel: string | null;
  /** When there is no endpoint and the saved model is absent from the price table, classification uses the engine's model. */
  classifyModelUnmeasured: boolean;
  /** Whether the custom classification endpoint has a saved key. The panel never sees its value. */
  classifyKeyConfigured: boolean;
  /** Provider voices. Empty for engines with no voice choice, such as the simulated engine. */
  voices: EngineVoice[];
  defaultVoice: string | null;
  keyConfigured: boolean;
  /** Latest test of the current key, or `null` if it has never been tested. */
  keyCheck: KeyCheck | null;
  priceCheckedOn: string;
  priceSource: string;
  /**
   * Only for the pipeline (slice 5b-1), an engine that assembles `agents.pipeline` components. It cannot be
   * an agent's engine: the panel shows it disabled and API rejects storing it in `engine`.
   */
  assembled?: true;
  /** For the pipeline, report why this server has it disabled, or `null` when the directory already has the required components. */
  unavailable?: { reason: "no_live_transcriber" | "no_transcriber_key" } | null;
}

/** Agent engines allowed in `engine`. Exclude the component-assembling pipeline (slice 5b-1). */
export const agentEngines = (engines: readonly Engine[] | undefined): Engine[] => (engines ?? []).filter((engine) => engine.assembled !== true);

export interface ToolInfo {
  name: string;
  description: string;
}

export type { HealthLine, HealthStatus };
export interface HealthReport {
  worst: HealthStatus;
  checks: HealthLine[];
}

export interface PanelNotification {
  id: string;
  callId: string | null;
  body: string;
  createdAt: string;
  readAt: string | null;
  followUpId: string | null;
  followUpTitle: string | null;
  followUpStatus: FollowUpStatus | null;
  /** Only update notices have a subject. The bell gives installation admins a link for that notice. */
  subject: "installation_update" | null;
}

export type FollowUpStatus = "open" | "done" | "canceled";
export interface FollowUp {
  id: string;
  callId: string | null;
  caller: string | null;
  title: string;
  details: string;
  ownerUserId: string | null;
  ownerName: string | null;
  dueAt: string;
  /** When the follow-up becomes overdue: one day past its due date, using the core rule calculated on the server. */
  overdueAt: string;
  status: FollowUpStatus;
  closedAt: string | null;
  closedBy: string | null;
  closedByName: string | null;
  closingNote: string | null;
  createdAt: string;
  /** Whether the person can reassign and close the follow-up. Operators can do so for their own and the team's follow-ups. */
  canChange: boolean;
}
export interface FollowUpList {
  items: FollowUp[];
  retentionDays: number | null;
  /** For one call's list only (`?callId=`), names mentioned by follow-up events. */
  people?: Person[];
}
export interface Person {
  id: string;
  name: string;
}

export interface OutboundPolicy {
  enabled: boolean;
  purpose: string | null;
  legalBasis: string | null;
  dailyCapPerLine: number;
  windowStart: string;
  windowEnd: string;
  maxAttemptsPerContact: number;
  timezone: string;
}

export interface Costs {
  from: string;
  to: string;
  totalCents: number;
  /** Number of unmeasured ledger entries for the period. Each subtotal has its own count. If nonzero, the amount omits part of the actual spend. */
  unmeasuredCount: number;
  /** Number of estimated ledger entries for the period. Each subtotal has its own count. Estimates are included and favor the high side. */
  estimatedCount: number;
  byDay: Array<{ day: string; costCents: number; billedSeconds: number; unmeasuredCount: number; estimatedCount: number }>;
  byAgent: Array<{ agentId: string | null; name: string | null; costCents: number; calls: number; unmeasuredCount: number; estimatedCount: number }>;
  /**
   * `source` is `analyst` for live analyst entries (R6), separate from the same model's speech filter
   * entries. It is `test` for agent tests (slice 7b), separate from the same engine's calls. `piece`
   * identifies a pipeline component for the entry (slice 5c), with `label` as its name. It is null
   * elsewhere.
   */
  byEngine: Array<{ engine: string; source: "analyst" | "test" | null; piece: "transcriber" | "brain" | "synthesizer" | null; label: string; costCents: number; callSeconds: number; priceCheckedOn: string | null; priceSource: string | null; unmeasuredCount: number; estimatedCount: number }>;
}

export interface Setting<T> {
  key: string;
  value: T | null;
}

/** A group of measured pipeline turns for an agent (slice 5c). */
export interface PipelineLatencyGroup {
  turns: number;
  calls: number;
  /** Median `totalMs`, measured in milliseconds from caller speech ending to the first agent audio. */
  p50Ms: number;
}

/** `GET /agents/{id}/pipeline-latency` measures response time for this agent's pipeline on recent calls. */
export interface PipelineLatency {
  recentCalls: number;
  /** Median target for turns without a tool call (section 3.5 of the pipeline design). */
  goalP50Ms: number;
  /** The target applies to turns without tool calls. Null when no turns were measured. */
  withoutTool: PipelineLatencyGroup | null;
  /** Measure turns with a tool call separately because response time includes the tool's duration. */
  withTool: PipelineLatencyGroup | null;
}

/** Tool from a MCP server as discovered, with the operator's selections. */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  fingerprint: string;
  supported: boolean;
  allowed: boolean;
  writes: boolean;
  /** Require human approval before each tool call during the conversation. Off by default. */
  needsApproval: boolean;
  /** Display the server's hint without using it to decide `writes`. */
  readOnlyHint?: boolean;
}

/** A MCP server as returned by `GET /mcp-servers`. Report only whether the secret exists. */
export interface McpServer {
  slug: string;
  label: string;
  url: string;
  headerName: string;
  secret: { configured: boolean };
  timeoutSeconds: number;
  fetchedAt: string;
  tools: McpTool[];
  /** Agents using tools on this server, by name. */
  agents: Array<{ id: string; name: string; tools: string[] }>;
}

/** Result of discovery or refreshing discovery. */
export interface McpLookup {
  tools: Array<Omit<McpTool, "allowed" | "writes" | "needsApproval"> & { allowed?: boolean; writes?: boolean; needsApproval?: boolean }>;
  omitted: number;
  incomplete: boolean;
  /** Per-tool changes, returned only on refresh. */
  changes?: Array<{ name: string; change: "new" | "changed" | "gone" | "same" }>;
}
