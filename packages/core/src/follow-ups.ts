import { ERASED_TEXT } from "./erasures";
import { recordEvent } from "./events";
import { enqueueTask } from "./queue";
import type { OrgQuery } from "./types";

/**
 * Follow-ups with an owner, deadline, and closure. This is the only write path for `follow_ups`.
 * Each change adds an event to the originating call timeline with the ID, owner, due date, and
 * state. Free text such as titles, details, and closure notes stays inside the follow-up, where
 * retention covers it (decision 0014).
 */

export type FollowUpStatus = "open" | "done" | "canceled";
/**
 * `due`: reminder at the scheduled time. `overdue`: a single notice for a follow-up that is still
 * open a day later.
 */
export type FollowUpStage = "due" | "overdue";

/** Queue task that reminds the owner (`apps/routines/src/routines/follow_up.ts`). */
export const FOLLOW_UP_TASK = "follow_up";
/**
 * A follow-up becomes "overdue" when it is still open one day after the deadline. After the
 * deadline but before that point, it is "due now". The routine uses this constant to send the
 * notice, and the panel uses it for labels and filtering.
 */
export const FOLLOW_UP_OVERDUE_AFTER_MS = 24 * 60 * 60 * 1000;
export const FOLLOW_UP_TITLE_MAX = 200;
export const FOLLOW_UP_NOTE_MAX = 500;

interface Snapshot {
  call_id: string | null;
  owner_user_id: string | null;
  due_at: Date;
  status: FollowUpStatus;
}

const eventOf = (id: string, row: Snapshot, extra: object = {}): object => ({
  followUpId: id,
  ownerUserId: row.owner_user_id,
  dueAt: row.due_at.toISOString(),
  status: row.status,
  ...extra,
});

/**
 * Finds an active team `member` and excludes support links. Returns `null` otherwise. `for share`
 * holds the row to commit so a concurrent deactivation on that row waits and
 * `returnFollowUpsToTeam` returns the follow-up to the team afterward. If deactivation happened
 * first, the read already sees it.
 */
async function activePerson(q: OrgQuery, userId: string): Promise<string | null> {
  return (await q.one<{ id: string }>("select id from users where id = $1 and kind = 'member' and disabled_at is null for share", [userId]))?.id ?? null;
}

/**
 * Identifies the fixed-rule supervisor (`review_call`) and its reason when it opens a follow-up
 * instead of the `create_task` tool. Goes into `source` and the event, without free text.
 */
export interface FollowUpOrigin {
  source: "review_call";
  case: string;
}

/**
 * Creates a follow-up from a call and queues the reminder for `dueAt`. The owner comes from the
 * agent's "Follow-up owner" setting. The model never chooses the owner. If absent or inactive,
 * assign the follow-up to the team. Use the phone number on the remote side of the call.
 */
export async function createFollowUp(
  q: OrgQuery,
  input: { callId: string; agentId: string | null; title: string; details: string; dueAt: Date; origin?: FollowUpOrigin },
  now: Date,
): Promise<{ id: string; ownerUserId: string | null; taskId: string }> {
  const origin = await q.one<{ configured: string | null; caller: string | null }>(
    `select (select follow_up_owner_user_id from agents where id = $2) as configured,
            case when c.direction = 'outbound' then c.to_e164 else c.from_e164 end as caller
       from calls c where c.id = $1`,
    [input.callId, input.agentId],
  );
  if (!origin) throw new Error(`Call ${input.callId} not found in this organization: the follow-up was not created`);
  const owner = origin.configured === null ? null : await activePerson(q, origin.configured);
  const row = await q.one<{ id: string } & Snapshot>(
    `insert into follow_ups (organization_id, call_id, caller_e164, title, details, owner_user_id, due_at, created_at, source)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id, call_id, owner_user_id, due_at, status`,
    [q.organizationId, input.callId, origin.caller, input.title, input.details, owner, input.dueAt, now, input.origin?.source ?? null],
  );
  if (!row) throw new Error("Follow-up was not created");
  const by = input.origin === undefined ? {} : { source: input.origin.source, case: input.origin.case };
  await recordEvent(q, input.callId, "follow_up_created", eventOf(row.id, row, by), now);
  const taskId = await enqueueTask(q, { kind: FOLLOW_UP_TASK, payload: { followUpId: row.id, stage: "due" satisfies FollowUpStage }, callId: input.callId, runAt: input.dueAt });
  return { id: row.id, ownerUserId: row.owner_user_id, taskId };
}

export type AssignResult = "assigned" | "not_found" | "closed" | "owner_unavailable";

/**
 * Reassigns an open follow-up. `null` returns it to the team. An assignee must be active in the
 * organization.
 */
export async function assignFollowUp(q: OrgQuery, id: string, ownerUserId: string | null, now: Date): Promise<AssignResult> {
  if (ownerUserId !== null && (await activePerson(q, ownerUserId)) === null) return "owner_unavailable";
  const row = await q.one<Snapshot>(
    "update follow_ups set owner_user_id = $2 where id = $1 and status = 'open' returning call_id, owner_user_id, due_at, status",
    [id, ownerUserId],
  );
  if (!row) return (await q.one("select 1 from follow_ups where id = $1", [id])) ? "closed" : "not_found";
  if (row.call_id) await recordEvent(q, row.call_id, "follow_up_assigned", eventOf(id, row), now);
  return "assigned";
}

export type CloseResult = "closed" | "not_found" | "already_closed";

/** Closes an open follow-up as `done` or `canceled` with the closer's note. */
export async function closeFollowUp(
  q: OrgQuery,
  id: string,
  close: { status: Exclude<FollowUpStatus, "open">; note: string; closedBy: string },
  now: Date,
): Promise<CloseResult> {
  const row = await q.one<Snapshot>(
    // Close a follow-up erased at the data subject's request without a note. With no phone number
    // and an erased call, a later erasure request could not find new text on it.
    `update follow_ups set status = $2, closing_note = case when title = $6 then null else $3 end, closed_by = $4, closed_at = $5
      where id = $1 and status = 'open' returning call_id, owner_user_id, due_at, status`,
    [id, close.status, close.note, close.closedBy, now, ERASED_TEXT],
  );
  if (!row) return (await q.one("select 1 from follow_ups where id = $1", [id])) ? "already_closed" : "not_found";
  if (row.call_id) await recordEvent(q, row.call_id, "follow_up_closed", eventOf(id, row, { closedBy: close.closedBy }), now);
  return "closed";
}

/** On deactivation, return the person's open follow-ups to the team and record why on the timeline. */
export async function returnFollowUpsToTeam(q: OrgQuery, userId: string, now: Date): Promise<number> {
  const rows = await q.many<{ id: string } & Snapshot>(
    "update follow_ups set owner_user_id = null where owner_user_id = $1 and status = 'open' returning id, call_id, owner_user_id, due_at, status",
    [userId],
  );
  for (const row of rows) {
    if (row.call_id) await recordEvent(q, row.call_id, "follow_up_assigned", eventOf(row.id, row, { reason: "owner_disabled" }), now);
  }
  return rows.length;
}

/**
 * Deletes follow-ups closed before `before` based on `closed_at` and returns the count. Retention
 * keeps open follow-ups because they are ongoing commitments. Their associated notifications
 * cascade when deleting closed follow-ups. Use only inside `withOrg` because the same `delete` in a
 * system transaction would reach every organization.
 */
export async function purgeFollowUps(q: OrgQuery, before: Date): Promise<number> {
  if (q.organizationId === "") throw new Error("purgeFollowUps runs inside withOrg, never withSystem: it would reach every organization");
  return q.exec("delete from follow_ups where status <> 'open' and closed_at < $1", [before]);
}
