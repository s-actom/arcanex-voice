import { fill } from "../i18n/locales";
import en from "../i18n/en/health";
import type { HealthAction, HealthReason } from "../i18n/en/health";
import type { KeyCheckView } from "./engine-key";
import { AGENT_SILENT_MINUTES } from "./update";
import type { VoiceHealth } from "./voice";
import type { WhatsAppView } from "./whatsapp";
import type { WhatsAppCallsView } from "./whatsapp-calls";

/**
 * Each check decides one health row from observations that the route reads from the database, voice process,
 * or WAHA.
 *
 * The order follows troubleshooting from the outside in. Add each new system component explicitly and update
 * Compose and `install/healthcheck.sh` alongside it.
 */
export const HEALTH_ORDER = ["panel", "database", "voice", "telephony", "routines", "agent", "trunk", "engine", "whatsapp", "whatsapp_calls"] as const;
export type HealthId = (typeof HEALTH_ORDER)[number];
export type HealthStatus = "ok" | "warn" | "fail";
type Params = Record<string, string | number>;

/** The `fail` helper accepts only reasons that have a suggested action in the dictionary. */
export interface HealthCheck {
  status: HealthStatus;
  reason: HealthReason;
  params: Params;
  action: HealthAction | null;
}
export interface HealthLine extends HealthCheck {
  id: HealthId;
  /** The English terminal message for install/healthcheck.sh. The panel localizes `reason`. */
  detail: string;
}

const actionOf = (reason: HealthReason): HealthAction | null => (reason in en.actions ? (reason as HealthAction) : null);
const ok = (reason: HealthReason, params: Params = {}): HealthCheck => ({ status: "ok", reason, params, action: null });
const warn = (reason: HealthReason, params: Params = {}): HealthCheck => ({ status: "warn", reason, params, action: actionOf(reason) });
const fail = (reason: HealthReason & HealthAction, params: Params = {}): HealthCheck => ({ status: "fail", reason, params, action: reason });

/**
 * A routine can take up to about 10 seconds, as bounded by WAHA and webhook timeouts. The worker claims
 * overdue tasks promptly. A two-minute delay amounts to about a dozen tasks ahead and usually signals a
 * spike. At ten minutes, the worker treats an active task as abandoned.
 */
export const ROUTINES_LATE_MINUTES = 2;
export const ROUTINES_STUCK_MINUTES = 10;

const minutes = (from: Date, to: Date): number => (to.getTime() - from.getTime()) / 60_000;

export const panelLine = (): HealthCheck => ok("panel_ok");

export const databaseLine = (answered: boolean): HealthCheck => (answered ? ok("database_ok") : fail("database_down"));

/** `null` means the voice process did not respond. */
export const voiceLine = (voice: VoiceHealth | null): HealthCheck => (voice ? ok("voice_ok") : fail("voice_down"));

export function telephonyLine(voice: VoiceHealth | null): HealthCheck {
  if (!voice) return warn("needs_voice");
  return voice.asterisk.status === "ok" ? ok("telephony_ok") : fail("telephony_down");
}

/** `null` means the database did not respond. Check listeners first, since an empty queue can still have a stopped consumer. */
export function routinesLine(queue: { listeners: number; oldestDueAt: Date | null } | null, now: Date): HealthCheck {
  if (!queue) return warn("needs_database");
  if (queue.listeners === 0) return fail("routines_not_listening");
  const waited = queue.oldestDueAt ? minutes(queue.oldestDueAt, now) : 0;
  const when = queue.oldestDueAt?.toISOString() ?? "";
  if (waited >= ROUTINES_STUCK_MINUTES) return fail("routines_stuck", { when });
  if (waited >= ROUTINES_LATE_MINUTES) return warn("routines_late", { when });
  return ok("routines_ok");
}

/**
 * `null` means the database did not respond. A missing update agent is a warning because the installation
 * remains usable and terminal updates still work, as in `install/healthcheck.sh`.
 */
export function agentLine(agent: { lastSeenAt: Date | null } | null, now: Date): HealthCheck {
  if (!agent) return warn("needs_database");
  if (!agent.lastSeenAt) return warn("agent_never");
  const when = agent.lastSeenAt.toISOString();
  return minutes(agent.lastSeenAt, now) > AGENT_SILENT_MINUTES ? warn("agent_silent", { when }) : ok("agent_ok", { when });
}

export function trunkLine(voice: VoiceHealth | null): HealthCheck {
  if (!voice) return warn("needs_voice");
  const total = voice.trunks.length;
  const down = voice.trunks.filter((line) => line.status !== "ok").length;
  if (total === 0) return warn("trunk_none");
  if (down === 0) return ok("trunk_ok");
  return voice.trunks.some((line) => line.status === "fail") ? fail("trunk_down", { down, total }) : warn("trunk_down", { down, total });
}

export interface EngineKeys {
  /** Number of stored engine keys. */
  keys: number;
  /** The latest check for each tested key, with the engine name. Changing a key clears its check. */
  checks: Array<{ engine: string; check: KeyCheckView }>;
}

const KEY_CHECK_LINE: Record<KeyCheckView["result"], "fail" | "warn" | "ok"> = {
  rejected: "fail",
  model_unavailable: "fail",
  no_credit: "fail",
  // Treat this as a failure because calls on this engine will be refused until someone intervenes.
  region_unavailable: "fail",
  rate_limited: "warn",
  unreachable: "warn",
  provider_error: "warn",
  unexpected_response: "warn",
  accepted: "ok",
  not_needed: "ok",
};

/**
 * `null` means the database did not respond. Use the latest stored check for each key. Open tabs refresh
 * every minute, so reading health must not trigger another check. The worst result determines the status. A
 * saved key without a check counts as `ok`.
 */
export function engineLine(engines: EngineKeys | null): HealthCheck {
  if (engines === null) return warn("needs_database");
  if (engines.keys === 0) return warn("engine_none");
  const params = ({ engine, check }: EngineKeys["checks"][number]): Params => ({ engine, when: check.checkedAt, model: check.model ?? "" });
  const failed = engines.checks.find(({ check }) => KEY_CHECK_LINE[check.result] === "fail");
  if (failed?.check.result === "rejected") return fail("engine_key_rejected", params(failed));
  if (failed?.check.result === "model_unavailable") return fail("engine_model_unavailable", params(failed));
  if (failed?.check.result === "region_unavailable") return fail("engine_region_unavailable", params(failed));
  if (failed) return fail("engine_no_credit", params(failed));
  const inconclusive = engines.checks.find(({ check }) => KEY_CHECK_LINE[check.result] === "warn");
  if (inconclusive) return warn("engine_check_inconclusive", params(inconclusive));
  const oldest = engines.checks.toSorted((a, b) => a.check.checkedAt.localeCompare(b.check.checkedAt))[0];
  if (!oldest || engines.checks.length < engines.keys) return ok("engine_ok");
  return ok("engine_key_accepted", params(oldest));
}

/**
 * The unauthenticated route aggregates installation health. It reports the status and the suggested action
 * while keeping each organization's provider, model, and check date private.
 */
export function anonymousEngineLine(line: HealthCheck): HealthCheck {
  if (line.reason === "engine_key_accepted") return ok("engine_ok");
  if (!("engine" in line.params)) return line;
  return line.status === "fail" ? fail("engine_key_problem") : warn("engine_key_problem");
}

/**
 * WhatsApp settings provides the connection state through `observe`. `"down"` means WAHA did not respond,
 * and `null` means the database did not respond. The service is optional, so absent is `ok` and an installed
 * service that is down is a warning.
 */
export function whatsappLine(view: WhatsAppView | "down" | null): HealthCheck {
  if (!view) return warn("needs_database");
  if (view === "down") return warn("whatsapp_service_down");
  if (view.service === "absent" || view.service === "removing") return ok("whatsapp_absent");
  if (!view.available) return warn("whatsapp_unavailable");
  if (view.service === "preparing") return ok("whatsapp_preparing");
  if (view.service === "failed") return warn("whatsapp_service_failed");
  if (view.status === "connected") return ok("whatsapp_connected");
  return view.status === "failed" ? warn("whatsapp_dropped") : warn("whatsapp_no_number");
}

/**
 * WhatsApp calling is optional, so an absent service is `ok`. A service that is down, has no number, or has
 * lost its connection is a warning. `"down"` means the voice process or WaCalls did not respond. `null`
 * means the database did not respond.
 *
 * WhatsApp may deliver calls only to the phone even when its device is paired and has an assigned agent
 * (#489). The check is `ok` after a call has arrived since connection (`lastCallAt`). Until then it reports
 * a warning.
 */
export function whatsappCallsLine(view: WhatsAppCallsView | "down" | null, lastCallAt: Date | null = null): HealthCheck {
  if (!view) return warn("needs_database");
  if (view === "down") return warn("whatsapp_calls_service_down");
  if (view.service === "absent" || view.service === "removing") return ok("whatsapp_calls_absent");
  if (!view.available) return warn("whatsapp_calls_unavailable");
  if (view.service === "preparing") return ok("whatsapp_calls_preparing");
  if (view.service === "failed") return warn("whatsapp_calls_service_failed");
  if (view.status === "connected") {
    if (!view.agentId) return warn("whatsapp_calls_no_agent");
    if (lastCallAt) return ok("whatsapp_calls_connected", { when: lastCallAt.toISOString() });
    return warn("whatsapp_calls_unconfirmed", { when: view.connectedAt?.toISOString() ?? "" });
  }
  return view.status === "failed" ? warn("whatsapp_calls_dropped") : warn("whatsapp_calls_no_number");
}

/** Keep the rows in troubleshooting order and report the worst status. Omit rows unavailable to the current session. */
export function healthReport(lines: Partial<Record<HealthId, HealthCheck>>): { worst: HealthStatus; checks: HealthLine[] } {
  const checks = HEALTH_ORDER.flatMap((id) => {
    const line = lines[id];
    return line ? [{ id, ...line, detail: fill(en.reasons[line.reason], line.params) }] : [];
  });
  const worst = checks.some((line) => line.status === "fail") ? "fail" : checks.some((line) => line.status === "warn") ? "warn" : "ok";
  return { worst, checks };
}
