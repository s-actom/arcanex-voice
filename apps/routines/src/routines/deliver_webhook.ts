import { createHash } from "node:crypto";
import { MAX_TASK_ATTEMPTS, enqueueTask, recordEvent, storedCallAnalysisSchema, withOrg, type OrgQuery } from "@deskvoice/core";
import { SafeFetchTimeoutError, loadAllowedWebhooks, postToWebhook, webhooksWanting, type RegisteredWebhook } from "@deskvoice/tools";
import { z } from "zod";
import type { Routine } from "../types";

/** The only event this routine handles so far is the report for each call. */
const CALL_REPORT = "call.report";

const payloadSchema = z.object({ name: z.string().min(1), event: z.literal(CALL_REPORT) });

const OUTCOMES = ["booked", "callback_requested", "message_taken", "not_interested", "info_only", "unknown"] as const;

/**
 * The webhook payload has a strict schema. Add new fields here before sending them. It excludes
 * tokens, keys, secrets, and the caller's stored number (`from_e164`). The receiver associates the
 * report with the call through `callId` . The `summary` and analysis `evidence` draw from speech
 * and can include a number the caller said aloud. The text is sent as written. The dashboard and
 * release note explain that, and that erasure at the data subject's request does not delete copies
 * already at the destination (architecture decision DESA-298).
 */
export const callReportSchema = z.strictObject({
  event: z.literal(CALL_REPORT),
  callId: z.uuid(),
  agentId: z.uuid().nullable(),
  direction: z.enum(["inbound", "outbound"]),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  durationSeconds: z.number().int().nonnegative().nullable(),
  endReason: z.string().nullable(),
  outcome: z.enum(OUTCOMES).nullable(),
  summary: z.string().nullable(),
  /** The stored analysis, either complete or purged by retention, with its rubric score. */
  analysis: z.record(z.string(), z.unknown()).nullable(),
});
export type CallReport = z.infer<typeof callReportSchema>;

/** Every retry of one delivery shares a key. The receiver writes only once if it honors the header. */
export const reportIdempotencyKey = (callId: string, name: string): string => createHash("sha256").update(`${callId}\n${CALL_REPORT}\n${name}`).digest("hex");

/**
 * Queues a call report for each webhook subscribed to `call.report` , inside the caller's
 * transaction at the end of `classify_call_outcome` or in `summarize_call` when outcome and
 * analysis are off. With no subscription, nothing queues. Queues once per call and webhook. A rerun
 * skips an existing task or timeline outcome. The 7-day cleanup removes completed tasks, so the
 * timeline event prevents duplicates thereafter. It skips calls erased at the data subject's
 * request.
 */
export async function enqueueCallReports(q: OrgQuery, callId: string, at: Date): Promise<void> {
  const names = await webhooksWanting(q, CALL_REPORT);
  if (names.length === 0) return;
  const call = await q.one<{ erased: boolean }>("select erased_at is not null as erased from calls where id = $1", [callId]);
  if (!call || call.erased) return;
  for (const name of names) {
    const already = await q.one<{ n: number }>(
      `select (select count(*) from tasks where call_id = $1 and kind = 'deliver_webhook' and payload->>'name' = $2 and payload->>'event' = $3)
            + (select count(*) from call_events where call_id = $1 and kind in ('webhook_delivered', 'webhook_failed') and payload->>'name' = $2 and payload->>'event' = $3) as n`,
      [callId, name, CALL_REPORT],
    );
    if (Number(already?.n ?? 0) > 0) continue;
    const taskId = await enqueueTask(q, { kind: "deliver_webhook", payload: { name, event: CALL_REPORT }, callId });
    await recordEvent(q, callId, "task_queued", { taskId, kind: "deliver_webhook" }, at);
  }
}

/**
 * Delivery result codes translated by the timeline. `http` means the webhook returned an error, and
 * includes `status` . `timeout` means the endpoint did not reply in time. `unreachable` covers an
 * unresponsive address or rejection by the network guard. `not_registered` means the webhook was
 * removed or unsubscribed after enqueueing, so nothing is sent or retried. `erased` means the call
 * was erased at the caller's request, so nothing is sent.
 */
type DeliveryFailure = "http" | "timeout" | "unreachable" | "not_registered" | "erased";

interface ReportRow {
  agent_id: string | null;
  direction: "inbound" | "outbound";
  started_at: Date;
  ended_at: Date | null;
  end_reason: string | null;
  outcome: (typeof OUTCOMES)[number] | null;
  summary: string | null;
  analysis: unknown;
  analysis_score: number | null;
  erased: boolean;
}

function reportOf(callId: string, row: ReportRow): CallReport {
  const analysis = storedCallAnalysisSchema.safeParse(row.analysis);
  return callReportSchema.parse({
    event: CALL_REPORT,
    callId,
    agentId: row.agent_id,
    direction: row.direction,
    startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null,
    durationSeconds: row.ended_at ? Math.max(0, Math.round((row.ended_at.getTime() - row.started_at.getTime()) / 1000)) : null,
    endReason: row.end_reason,
    outcome: row.outcome,
    summary: row.summary,
    analysis: analysis.success ? { score: row.analysis_score, ...analysis.data } : null,
  });
}

/**
 * Sends the call report to a registered webhook (`{ name, event: "call.report" }`). It builds the
 * report from the current database summary and analysis at send time. All attempts share the same
 * `Idempotency-Key` . Each attempt adds `webhook_delivered` or `webhook_failed` to the timeline. A
 * failure throws so the queue retries (counted by `attempts` , up to `MAX_TASK_ATTEMPTS` ) without
 * changing the call or its other tasks.
 */
const routine: Routine = {
  kind: "deliver_webhook",
  async run(task, deps) {
    if (!task.callId) throw new Error("deliver_webhook needs a task with callId");
    const callId = task.callId;
    const { name, event } = payloadSchema.parse(task.payload);
    const attempt = task.attempts;
    const retrying = attempt < MAX_TASK_ATTEMPTS;
    const record = (outcome: { ok: true; status: number } | { ok: false; reason: DeliveryFailure; status?: number; retrying: boolean }): Promise<void> =>
      withOrg(deps.db, task.organizationId, (q) =>
        recordEvent(
          q,
          callId,
          outcome.ok ? "webhook_delivered" : "webhook_failed",
          outcome.ok ? { name, event, status: outcome.status, attempt } : { name, event, reason: outcome.reason, status: outcome.status ?? null, attempt, retrying: outcome.retrying },
          deps.clock.now(),
        ),
      );

    const pronto = await withOrg(deps.db, task.organizationId, async (q): Promise<{ refused: "not_registered" | "erased" } | { hook: RegisteredWebhook; report: CallReport }> => {
      const hook = (await loadAllowedWebhooks(q, deps.secretKey)).find((candidate) => candidate.name === name);
      if (!hook?.events?.includes(event)) return { refused: "not_registered" };
      const row = await q.one<ReportRow>(
        `select agent_id, direction, started_at, ended_at, end_reason, outcome, summary, analysis, analysis_score, erased_at is not null as erased
           from calls where id = $1`,
        [callId],
      );
      if (!row) throw new Error(`Call ${callId} not found in this organization`);
      if (row.erased) return { refused: "erased" };
      return { hook, report: reportOf(callId, row) };
    });
    if ("refused" in pronto) return record({ ok: false, reason: pronto.refused, retrying: false });

    let failure: { reason: "http" | "timeout" | "unreachable"; status?: number };
    try {
      const response = await postToWebhook(pronto.hook, pronto.report, deps, reportIdempotencyKey(callId, name));
      if (response.ok) return record({ ok: true, status: response.status });
      failure = { reason: "http", status: response.status };
    } catch (cause) {
      // No request reached the address because the network guard rejected it, the network failed,
      // or there were too many redirects.
      failure = { reason: cause instanceof SafeFetchTimeoutError ? "timeout" : "unreachable" };
    }
    await record({ ok: false, ...failure, retrying });
    throw new Error(`Webhook ${name} did not take the ${event}: ${failure.reason}${failure.status !== undefined ? ` HTTP ${failure.status}` : ""}`);
  },
};

export default routine;
