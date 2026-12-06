import { CALL_BACK_ATTEMPTS, CALL_BACK_INTERVAL_MINUTES } from "./drop-follow-up";
import { lockCall } from "./erasures";
import { recordEvent } from "./events";
import { createFollowUp } from "./follow-ups";
import { enqueueTask } from "./queue";
import type { Db, OrgQuery } from "./types";
import { withSystem } from "./with-org";

/**
 * Callback after a dropped call (2026-11-16-follow-up-da-ligacao-que-caiu design, section 3.6,
 * slice 3). Three steps own the flow, and only the last talks to Asterisk. 1. Review
 * (`review_call`, mode `call_back`) schedules attempt 1 with `scheduleCallBack`. 2. At the
 * scheduled time, routine `call_back` sets the row to `due` and notifies the `call_backs` channel.
 * 3. The voice process claims the `due` row and calls `startOutboundCall`. It checks outbound
 * policy (`checkOutboundAllowed`) in the same transaction that creates the call. `settleCallBack`
 * writes each attempt's outcome to the original timeline (`drop_follow_up_result`, section 3.7) and
 * opens a fallback follow-up when the callback does not happen. A callback never triggers another
 * callback. Review of a call with `calls.call_back_of` ends here.
 */

/** Queue task that sets the row to `due` (`apps/routines/src/routines/call_back.ts`). */
export const CALL_BACK_TASK = "call_back";
/** The `pg_notify` channel that wakes the voice process. */
export const CALL_BACKS_CHANNEL = "call_backs";

export type CallBackStatus = "scheduled" | "due" | "placed" | "refused" | "expired" | "cancelled";

/** `startOutboundCall` refusals before a `calls` row exists. */
export const CALL_BACK_REFUSALS_BEFORE_CALL = ["invalid_number", "agent_not_found", "agent_disabled", "no_line"] as const;
/**
 * All values allowed by `call_backs.refusal_code`: policy codes, pre-call refusals, and origination
 * failure.
 */
export const CALL_BACK_REFUSAL_CODES = [
  "organization_suspended",
  "outbound_disabled",
  "outbound_not_allowed",
  "spend_cap_reached",
  "outside_window",
  "do_not_call",
  "daily_cap_reached",
  "attempts_exhausted",
  ...CALL_BACK_REFUSALS_BEFORE_CALL,
  "originate_failed",
] as const;
export type CallBackRefusalCode = (typeof CALL_BACK_REFUSAL_CODES)[number];
export const isCallBackRefusalCode = (code: unknown): code is CallBackRefusalCode => (CALL_BACK_REFUSAL_CODES as readonly unknown[]).includes(code);

/** Actions for a callback's `drop_follow_up_result`. */
export type CallBackResultAction = "call_back_placed" | "call_back_refused" | "call_back_expired" | "call_back_answered" | "call_back_not_answered";

/**
 * Payload for a callback's `drop_follow_up_result`: fixed fields only, with no free text or phone
 * numbers.
 */
export interface CallBackResultPayload {
  action: CallBackResultAction;
  attempt: number;
  callId?: string;
  refusalCode?: CallBackRefusalCode;
  costCents?: number;
}

/**
 * Fixed reason used in the fallback follow-up title, "Call back <number>: the callback was not
 * made: <reason>".
 */
export const CALL_BACK_FAILED_REASON: Record<CallBackRefusalCode | "not_answered" | "expired", string> = {
  not_answered: "no one answered",
  expired: "the voice service did not dial in time",
  organization_suspended: "the organization is suspended",
  outbound_disabled: "outbound calls are disabled",
  outbound_not_allowed: "the installation administrator blocked outbound calls",
  spend_cap_reached: "the organization reached its monthly spending limit",
  outside_window: "it was outside the outbound calling window",
  do_not_call: "the number is on the do-not-call list",
  daily_cap_reached: "the line reached its daily call limit",
  attempts_exhausted: "the number reached its attempt limit",
  invalid_number: "the number is invalid",
  agent_not_found: "the agent no longer exists",
  agent_disabled: "the agent is disabled",
  no_line: "the agent has no outbound line",
  originate_failed: "the phone system could not dial",
};
export const CALL_BACK_FAILED_PHRASE = "the callback was not made";
export const callBackFailedTitle = (caller: string, reason: keyof typeof CALL_BACK_FAILED_REASON): string =>
  `Call back ${caller}: ${CALL_BACK_FAILED_PHRASE}: ${CALL_BACK_FAILED_REASON[reason]}`;
export const CALL_BACK_FAILED_DETAILS =
  "Automatically opened because the call dropped and the callback was not made. Check the call timeline.";

const MINUTE_MS = 60 * 1000;

/** A `call_backs` row as read by the three owners of this flow. */
export interface CallBackRow {
  id: string;
  origin_call_id: string;
  agent_id: string | null;
  to_e164: string | null;
  attempt: number;
  due_at: Date;
  status: CallBackStatus;
  result_call_id: string | null;
}
export const CALL_BACK_COLUMNS = "id, origin_call_id, agent_id, to_e164, attempt, due_at, status, result_call_id";

/**
 * Inserts `attempt` and queues `call_back` for `dueAt` in the transaction of `q`. The queue's
 * `run_at` provides the timing. Skip attempts above the fixed cap. The unique index on the original
 * call and attempt prevents duplicates.
 */
export async function scheduleCallBack(q: OrgQuery, input: { originCallId: string; agentId: string | null; toE164: string; attempt: number; dueAt: Date }, now: Date): Promise<string> {
  if (input.attempt < 1 || input.attempt > CALL_BACK_ATTEMPTS) throw new Error(`Call-back attempt ${input.attempt} is outside 1..${CALL_BACK_ATTEMPTS}`);
  const row = await q.one<{ id: string }>(
    `insert into call_backs (organization_id, origin_call_id, agent_id, to_e164, attempt, due_at, created_at)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [q.organizationId, input.originCallId, input.agentId, input.toE164, input.attempt, input.dueAt, now],
  );
  if (!row) throw new Error(`Call-back for call ${input.originCallId} was not created`);
  await enqueueTask(q, { kind: CALL_BACK_TASK, payload: { callBackId: row.id }, callId: input.originCallId, runAt: input.dueAt });
  return row.id;
}

/** Attempt outcome passed to `settleCallBack`. */
export type CallBackOutcome =
  | { action: "call_back_placed"; callId: string }
  | { action: "call_back_refused"; refusalCode: CallBackRefusalCode; callId?: string }
  | { action: "call_back_expired" }
  | { action: "call_back_answered"; callId: string; costCents: number }
  | { action: "call_back_not_answered"; callId: string; costCents: number };

/**
 * Records the attempt result on the original call and decides what follows (section 3.6, step 5).
 * The transaction of `q` already holds the `call_backs` row.
 * - `placed`: record the attempt and let the callback's review report its end here. - Answered:
 *   stop, even if the callback drops. - Unanswered with an attempt left: schedule the next attempt
 *   at `now + interval`. - Unanswered on the last attempt, refused except for `do_not_call`, or
 *   expired: create the same fallback follow-up as the supervisor (`source = 'review_call'`, one
 *   per call). - Refused with `do_not_call`: record only. Someone on the do-not-call list should
 *   not be called by staff either. If the original call was deleted at the data subject's request,
 *   skip the follow-up because it would restore the number.
 */
export async function settleCallBack(q: OrgQuery, row: CallBackRow, outcome: CallBackOutcome, now: Date): Promise<void> {
  const { erased } = await lockCall(q, row.origin_call_id);
  const payload: CallBackResultPayload = {
    action: outcome.action,
    attempt: row.attempt,
    ...("callId" in outcome && outcome.callId !== undefined && { callId: outcome.callId }),
    ...("refusalCode" in outcome && { refusalCode: outcome.refusalCode }),
    ...("costCents" in outcome && { costCents: outcome.costCents }),
  };
  await recordEvent(q, row.origin_call_id, "drop_follow_up_result", payload, now);

  let reason: keyof typeof CALL_BACK_FAILED_REASON | null = null;
  if (outcome.action === "call_back_expired") reason = "expired";
  else if (outcome.action === "call_back_refused" && outcome.refusalCode !== "do_not_call") reason = outcome.refusalCode;
  else if (outcome.action === "call_back_not_answered") {
    if (row.attempt < CALL_BACK_ATTEMPTS && row.to_e164 !== null && !erased) {
      await scheduleCallBack(
        q,
        { originCallId: row.origin_call_id, agentId: row.agent_id, toE164: row.to_e164, attempt: row.attempt + 1, dueAt: new Date(now.getTime() + CALL_BACK_INTERVAL_MINUTES * MINUTE_MS) },
        now,
      );
      return;
    }
    reason = "not_answered";
  }
  if (reason === null || erased) return;

  const origin = await q.one<{ caller: string | null }>("select from_e164 as caller from calls where id = $1", [row.origin_call_id]);
  if (!origin?.caller) return;
  if (await q.one("select 1 from follow_ups where call_id = $1 and source = 'review_call'", [row.origin_call_id])) return;
  await createFollowUp(
    q,
    {
      callId: row.origin_call_id,
      agentId: row.agent_id,
      title: callBackFailedTitle(origin.caller, reason),
      details: CALL_BACK_FAILED_DETAILS,
      dueAt: now,
      origin: { source: "review_call", case: "call_back_failed" },
    },
    now,
  );
}

/**
 * Lists `due` callbacks across organizations, oldest first, for the voice process to scan. Returns
 * only the ID and organization. The process later claims each row inside that organization's
 * `withOrg` using `for update skip locked`. This is the only cross-organization callback read.
 */
export async function dueCallBacks(db: Db, limit: number): Promise<Array<{ id: string; organizationId: string }>> {
  const rows = await withSystem(db, (q) => q.many<{ id: string; organization_id: string }>("select id, organization_id from call_backs where status = 'due' order by due_at, id limit $1", [limit]));
  return rows.map((row) => ({ id: row.id, organizationId: row.organization_id }));
}
