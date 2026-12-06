import { queueHealth, withOrg, withSystem, type OrgQuery } from "@deskvoice/core";
import { ApiError, SESSION_COOKIE, findSession, handlePublic, readCookie, type Session } from "../../../../../server/context";
import { readEngineKeys } from "../../../../../server/engine-key";
import { agentLine, anonymousEngineLine, databaseLine, engineLine, healthReport, panelLine, routinesLine, telephonyLine, trunkLine, voiceLine, whatsappCallsLine, whatsappLine, type EngineKeys, type HealthCheck, type HealthId } from "../../../../../server/health";
import { organizationTrunks, voiceHealthSchema, voiceRequest, type VoiceHealth } from "../../../../../server/voice";
import { observe, type WhatsAppView } from "../../../../../server/whatsapp";
import { observeCalls, type WhatsAppCallsView } from "../../../../../server/whatsapp-calls";

/**
 * The installer and `healthcheck.sh` can call this public route without a session. Return status and reason
 * for installation components only. Exclude addresses, line names, and configuration contents. This is also
 * why the route uses `withSystem`: without a session there is no organization for `withOrg`. The signed-in
 * panel also gets its organization's update agent, WhatsApp and WhatsApp calling. The voice engine is read
 * from the session's organization with provider, model, and date.
 *
 * Return `checks` in debugging order, `worst`, and each row keyed by its ID. `healthcheck.sh` uses those
 * keys to read `panel`, `trunk`, and `engine`, including when a previous version is present during an
 * update.
 */
export const GET = handlePublic({}, async ({ request, deps }) => {
  const now = deps.clock.now();
  const lines: Partial<Record<HealthId, HealthCheck>> = { panel: panelLine() };

  const token = readCookie(request, SESSION_COOKIE);
  let session: Session | null = null;
  let engineKeys: EngineKeys | null = null;
  try {
    // Resolve the session before checking the engine. With a session, read keys and tests for its
    // organization only. Without a session, aggregate across the installation and omit the details from the
    // public row.
    session = await findSession(deps, token);
    const organizationId = session?.organizationId;
    engineKeys = organizationId ? await withOrg(deps.db, organizationId, readEngineKeys) : await withSystem(deps.db, readEngineKeys);
  } catch (error) {
    // The database row reports database failure. Continue the other checks without it.
    process.stderr.write(`[panel] health: the database did not answer: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  const database = engineKeys !== null;
  lines.database = databaseLine(database);
  // If the database fails just after finding the session, the organization rows explain why their data is
  // missing.
  if (!database) session = null;

  let voice: VoiceHealth | null = null;
  try {
    voice = await voiceRequest(deps, "GET", "/health", voiceHealthSchema);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
  }
  lines.voice = voiceLine(voice);
  lines.telephony = telephonyLine(voice);
  lines.routines = routinesLine(database ? await queueHealth(deps.db, now) : null, now);

  // Without a session, aggregate telephony for the whole installation as `healthcheck.sh` expects.
  let trunks = voice;
  if (session) {
    const org = <T>(run: (q: OrgQuery) => Promise<T>): Promise<T> => withOrg(deps.db, session.organizationId, run);
    // With a session, count only the lines belonging to its organization.
    if (voice) trunks = await org((q) => organizationTrunks(q, voice));
    const agent = await org((q) => q.one<{ lastSeenAt: Date }>(`select last_seen_at as "lastSeenAt" from update_agent_status`));
    lines.agent = agentLine({ lastSeenAt: agent?.lastSeenAt ?? null }, now);
    let whatsapp: WhatsAppView | "down";
    try {
      whatsapp = await observe(deps, org, session.organizationId, { withQr: false });
    } catch (error) {
      // This row reports that WAHA did not respond.
      if (!(error instanceof ApiError)) throw error;
      whatsapp = "down";
    }
    lines.whatsapp = whatsappLine(whatsapp);
    let calls: WhatsAppCallsView | "down";
    try {
      calls = await observeCalls(deps, org, session.organizationId, { withQr: false });
    } catch (error) {
      // The voice process or WaCalls did not respond.
      if (!(error instanceof ApiError)) throw error;
      calls = "down";
    }
    // A call from WhatsApp since connecting proves it delivers calls to this device.
    const since = calls !== "down" && calls.status === "connected" ? calls.connectedAt : null;
    const lastCall = since
      ? await org((q) => q.one<{ at: Date | null }>(`select max(started_at) as at from calls where channel = 'whatsapp' and started_at >= $1`, [since]))
      : null;
    lines.whatsapp_calls = whatsappCallsLine(calls, lastCall?.at ?? null);
  } else if (!database && token) {
    // Without the database, the session cannot be verified. The organization rows explain why they are
    // unavailable.
    lines.agent = agentLine(null, now);
    lines.whatsapp = whatsappLine(null);
    lines.whatsapp_calls = whatsappCallsLine(null);
  }

  lines.trunk = trunkLine(trunks);
  const engine = engineLine(engineKeys);
  lines.engine = session ? engine : anonymousEngineLine(engine);
  const report = healthReport(lines);
  return { ...report, ...Object.fromEntries(report.checks.map((line) => [line.id, line])) };
});
