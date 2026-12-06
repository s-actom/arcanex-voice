import { access, rm } from "node:fs/promises";
import { PURGED_ANALYSIS_SQL, PURGED_TRANSCRIPT, recordOrgEvent } from "./events";
import { enqueueTask } from "./queue";
import { recordingPath } from "./recordings";
import type { Db, OrgQuery } from "./types";
import { withOrg } from "./with-org";

/**
 * Replacement for text removed at the data subject's request, including summaries, follow-up
 * titles, and notifications.
 */
export const ERASED_TEXT = "[apagado a pedido do titular]";

/**
 * Replacement for speech removed at the data subject's request. Keeps the retention marker
 * (`purged`) so existing readers of `{ "purged": true }` still understand it and adds the reason
 * (`erased`).
 */
export const ERASED_TRANSCRIPT = { ...PURGED_TRANSCRIPT, erased: true } as const;

/** Task that deletes recording files for erased calls. The panel only reads the directory. */
export const ERASE_RECORDINGS_TASK = "erase_recordings";

export interface ErasureCounts {
  calls: number;
  events: number;
  followUps: number;
  notifications: number;
  approvals: number;
  /** Agent notes (`caller_notes`) for the number or its calls. Delete whole rows. */
  notes: number;
  /** Existing recordings removed by `erase_recordings` after commit. */
  recordings: number;
}

const ERASED = `'{"erased": true}'::jsonb`;

/**
 * `deliver_notification` tasks for caller messages (`audience = 'caller'`) associated with calls in
 * `$1`.
 */
const CALLER_NOTICE_TASKS = `kind = 'deliver_notification' and payload->>'notificationId' in (select id::text from notifications where audience = 'caller' and call_id = any($1::uuid[]))`;

/**
 * Redaction rules for events on erased calls. Each rule defines which events it covers and how it
 * rewrites the payload. Keep facts such as event type, time, tool name, transfer destination, and
 * who stopped recording. Remove speech, arguments, messages, and the data subject's phone. `$1`
 * contains the calls. `$2` supplies the phone only to rules that use it.
 */
const EVENT_RULES: ReadonlyArray<{ where: string; set: string }> = [
  { where: "kind in ('transcript_user', 'transcript_agent') and payload ? 'text'", set: `'${JSON.stringify(ERASED_TRANSCRIPT)}'::jsonb` },
  // Same marker as retention (`purgeTranscripts`) so the panel only needs one.
  { where: "kind = 'recording_paused' and payload ? 'reason'", set: `(payload - 'reason') || '{"reasonPurged": true}'::jsonb || ${ERASED}` },
  { where: "kind = 'tool_called' and payload ? 'args'", set: `(payload - 'args') || ${ERASED}` },
  { where: "kind = 'tool_result' and payload ?| array['message', 'error']", set: `(payload - array['message', 'error']) || ${ERASED}` },
  { where: "kind = 'approval_requested' and payload ?| array['question', 'context']", set: `(payload - array['question', 'context']) || ${ERASED}` },
  { where: "kind = 'human_notified' and payload ? 'message'", set: `(payload - 'message') || ${ERASED}` },
  // Only a model-requested transfer has `summary` and a free-text `reason`. System transfers for
  // cost limits or engine failures use codes (`cost_ceiling`, `engine_failed`) and remain
  // unchanged.
  { where: "kind = 'transfer_started' and payload ? 'summary'", set: `(payload - array['reason', 'summary']) || ${ERASED}` },
  // Agent handoff. Remove the model's free-text reason and summary about the caller. Keep agent IDs
  // and names.
  { where: "kind = 'agent_handoff' and payload ?| array['reason', 'summary']", set: `(payload - array['reason', 'summary']) || ${ERASED}` },
  { where: "kind = 'dtmf_sent' and payload ? 'digits'", set: `(payload - 'digits') || ${ERASED}` },
  // A caller message delivery error can echo the number (WAHA returns "<number> is not on
  // WhatsApp"). The task and notification are covered by `CALLER_NOTICE_TASKS`. Keep delivery
  // errors for team notifications.
  { where: `kind = 'task_finished' and payload ? 'error' and payload->>'taskId' in (select id::text from tasks where ${CALLER_NOTICE_TASKS})`, set: `(payload - 'error') || ${ERASED}` },
  // Set the data subject's phone to null in events (`call_started`, `call_refused`). Keep the
  // company line.
  { where: "payload->>'from' = $2", set: `jsonb_set(payload, '{from}', 'null'::jsonb) || ${ERASED}` },
  { where: "payload->>'to' = $2", set: `jsonb_set(payload, '{to}', 'null'::jsonb) || ${ERASED}` },
];

const paramsOf = (where: string, ids: string[], phoneE164: string): unknown[] => (where.includes("$2") ? [ids, phoneE164] : [ids]);

/**
 * Match `$1` as the remote side of the call: the caller on inbound (`from_e164`), the recipient on
 * outbound (`to_e164`). The company side never matches. Both erasure and exports for a data subject
 * use this rule. `alias` is the prefix of the `calls` table in the query (`"c."`) or empty.
 */
export const callerSideSql = (alias = ""): string =>
  `((${alias}direction = 'inbound' and ${alias}from_e164 = $1) or (${alias}direction = 'outbound' and ${alias}to_e164 = $1))`;

/** Remote phone number as a column, on the same side `callerSideSql` matches. */
export const CALLER_PHONE_SQL = "case when direction = 'outbound' then to_e164 else from_e164 end";

const SUBJECT_WHERE = callerSideSql();

// Follow-ups for the data subject, matched by phone or originating call. Notifications from those
// calls and follow-ups.
const FOLLOW_UPS_WHERE = "(caller_e164 = $1 or call_id = any($2::uuid[]))";
// Notes for the data subject, matched by phone or originating call. Delete whole rows as in
// retention cleanup.
const NOTES_WHERE = "(caller_e164 = $1 or call_id = any($2::uuid[]))";
const NOTIFICATIONS_WHERE = `(call_id = any($2::uuid[]) or follow_up_id in (select id from follow_ups where ${FOLLOW_UPS_WHERE}))`;

/**
 * Match calls where the number is on the other side: the caller (`from_e164`, inbound) or recipient
 * (`to_e164`, outbound). A company line does not match calls just because they used that line.
 * Exclude previously erased calls so repeated requests do not count them again. Only ended calls
 * qualify. A call that starts after the active-call check and before commit must not be marked
 * erased while it is still recording and may be included in a new request.
 */
export async function callsOfCaller(q: OrgQuery, phoneE164: string): Promise<string[]> {
  const rows = await q.many<{ id: string }>(`select id from calls where ${SUBJECT_WHERE} and erased_at is null and ended_at is not null order by started_at`, [phoneE164]);
  return rows.map((row) => row.id);
}

/**
 * Is a call for this number still active? Wait to erase it because the voice session could
 * otherwise write speech, events, and audio after deletion.
 */
export async function hasLiveCall(q: OrgQuery, phoneE164: string): Promise<boolean> {
  const row = await q.one(`select 1 from calls where ${SUBJECT_WHERE} and (status in ('ringing', 'in_progress') or ended_at is null) limit 1`, [phoneE164]);
  return row !== null;
}

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

/**
 * Number of recordings currently on disk for these calls. Count `.part` files too. A call can
 * already have `ended_at` while the voice process finishes and replaces the file with a `.wav`.
 */
export async function countRecordings(dir: string, organizationId: string, callIds: string[]): Promise<number> {
  let found = 0;
  for (const callId of callIds) {
    const file = recordingPath(dir, organizationId, callId);
    if ((await exists(file)) || (await exists(`${file}.part`))) found += 1;
  }
  return found;
}

/**
 * Locks the call row until the transaction ends and reports whether it was erased at the data
 * subject's request. Post-call text writers call this within their write transaction. Erasure locks
 * the same rows first, so one transaction waits for the other to commit and no text can slip in
 * after deletion.
 */
export async function lockCall(q: OrgQuery, callId: string): Promise<{ erased: boolean }> {
  const row = await q.one<{ erased: boolean }>("select erased_at is not null as erased from calls where id = $1 for share", [callId]);
  return { erased: row?.erased ?? false };
}

/**
 * Preview of what the request would cover now without deleting anything. Uses the same filters as
 * `eraseCaller` when writing so the preview count matches the receipt count.
 */
export async function countCallerData(q: OrgQuery, options: { dir: string; phoneE164: string }): Promise<ErasureCounts & { live: boolean }> {
  const { dir, phoneE164 } = options;
  const ids = await callsOfCaller(q, phoneE164);
  const events = new Set<string>();
  for (const rule of EVENT_RULES) {
    const rows = await q.many<{ id: string }>(`select id from call_events where call_id = any($1::uuid[]) and ${rule.where}`, paramsOf(rule.where, ids, phoneE164));
    for (const row of rows) events.add(String(row.id));
  }
  const count = async (sql: string, params: unknown[]): Promise<number> => Number((await q.one<{ n: string }>(sql, params))?.n ?? 0);
  return {
    calls: ids.length,
    events: events.size,
    followUps: await count(`select count(*) as n from follow_ups where ${FOLLOW_UPS_WHERE}`, [phoneE164, ids]),
    notifications: await count(`select count(*) as n from notifications where ${NOTIFICATIONS_WHERE}`, [phoneE164, ids]),
    approvals: await count("select count(*) as n from approvals where call_id = any($1::uuid[])", [ids]),
    notes: await count(`select count(*) as n from caller_notes where ${NOTES_WHERE}`, [phoneE164, ids]),
    recordings: await countRecordings(dir, q.organizationId, ids),
    live: await hasLiveCall(q, phoneE164),
  };
}

/**
 * Handles a data subject's erasure request in one transaction. For ended calls where the number is
 * the remote party (`callerSideSql`), remove speech and personal text: transcript, summary,
 * outcome evidence, analysis text, reason for stopping recording, tool arguments and messages,
 * approval and notification text, follow-ups found by phone or call, and agent notes found the
 * same way (delete the entire notes). Set the subject's phone to null in calls, events, follow-ups,
 * callbacks (`call_backs.to_e164`), and the caller message (`notifications.target` for `caller`).
 * Clear the caller message's delivery error from the notification, task, and `task_finished`
 * event because it can repeat the number.
 *
 * Keep the record of service, including time, duration, cost, outcome, analysis score, and who
 * stopped recording. It is not speech and supports billing and reporting. Keep the do-not-call
 * entry so the erasure does not allow calls to someone who opted out.
 *
 * The panel mounts the recordings directory read-only. Deleting a file before commit would also
 * prevent restoring it on rollback. Instead, queue `erase_recordings`, visible only after commit.
 * The routine deletes files for every call with `erased_at`, so a later run removes any file that
 * was left behind without recounting database rows.
 *
 * Return `"live_call"` while a call for this number is active. Use only inside `withOrg` because
 * the same `update` from a system transaction would reach every organization.
 */
export async function eraseCaller(q: OrgQuery, options: { dir: string; phoneE164: string; now: Date }): Promise<ErasureCounts | "live_call"> {
  if (q.organizationId === "") throw new Error("eraseCaller runs inside withOrg, never withSystem: it would reach every organization");
  const { dir, phoneE164, now } = options;
  if (await hasLiveCall(q, phoneE164)) return "live_call";

  const ids = await callsOfCaller(q, phoneE164);
  // Lock calls before any write. Post-call writers of summaries, outcomes, and notifications lock
  // the same row through `lockCall` or `update ... and erased_at is null`, and wait here if needed.
  await q.exec("select 1 from calls where id = any($1::uuid[]) for update", [ids]);
  const recordings = await countRecordings(dir, q.organizationId, ids);

  const events = new Set<string>();
  for (const rule of EVENT_RULES) {
    const rows = await q.many<{ id: string }>(
      `update call_events set payload = ${rule.set} where call_id = any($1::uuid[]) and ${rule.where} returning id`,
      paramsOf(rule.where, ids, phoneE164),
    );
    for (const row of rows) events.add(String(row.id));
  }

  // Clear notifications before follow-ups so notification filters can still find the follow-ups by
  // phone. A caller message (`audience = 'caller'`) includes the data subject's number in `target`
  // and can include it in a delivery error (WAHA returns "<number> is not on WhatsApp"). Clear
  // both, along with any delivery task error. Team notifications have a team member's number, so
  // their `target` and error stay intact.
  await q.exec(`update tasks set last_error = $2 where last_error is not null and ${CALLER_NOTICE_TASKS}`, [ids, ERASED_TEXT]);
  const notifications = await q.exec(
    `update notifications set body = $3,
       target = case when audience = 'caller' then null else target end,
       error = case when audience = 'caller' and error is not null then $3 else error end
     where ${NOTIFICATIONS_WHERE}`,
    [phoneE164, ids, ERASED_TEXT],
  );
  const followUps = await q.exec(`update follow_ups set title = $3, details = '', closing_note = null, caller_e164 = null where ${FOLLOW_UPS_WHERE}`, [
    phoneE164,
    ids,
    ERASED_TEXT,
  ]);
  // Reminder tasks queued before the update include the follow-up title and details in the payload.
  await q.exec(`update tasks set payload = payload || jsonb_build_object('title', $2::text, 'details', '') where call_id = any($1::uuid[]) and payload ? 'title'`, [ids, ERASED_TEXT]);
  // The note contains personal text. Delete the entire row, as in memory retention.
  const notes = await q.exec(`delete from caller_notes where ${NOTES_WHERE}`, [phoneE164, ids]);
  const approvals = await q.exec(`update approvals set question = $2, context = ${ERASED} where call_id = any($1::uuid[])`, [ids, ERASED_TEXT]);
  // Clear the caller's number from the callback (`call_backs.to_e164`). Cancel pending callbacks
  // because there is no number left to dial.
  await q.exec(
    `update call_backs set to_e164 = null, status = case when status in ('scheduled', 'due') then 'cancelled' else status end
      where origin_call_id = any($1::uuid[]) or to_e164 = $2`,
    [ids, phoneE164],
  );

  const calls = await q.exec(
    `update calls set
       summary = case when summary is null then null else $2 end,
       outcome_evidence = null,
       analysis = case when analysis is null or analysis ? 'purged' then analysis else ${PURGED_ANALYSIS_SQL} end,
       recording_pause_reason = null,
       from_e164 = case when from_e164 = $1 then null else from_e164 end,
       to_e164 = case when to_e164 = $1 then null else to_e164 end,
       erased_at = $3
     where id = any($4::uuid[]) and erased_at is null`,
    [phoneE164, ERASED_TEXT, now, ids],
  );

  const queued = await q.one("select 1 from tasks where kind = $1 and status = 'queued'", [ERASE_RECORDINGS_TASK]);
  const erasedBefore = await q.one("select 1 from calls where erased_at is not null limit 1");
  if (!queued && erasedBefore) await enqueueTask(q, { kind: ERASE_RECORDINGS_TASK, payload: {}, runAt: now });

  return { calls, events: events.size, followUps, notifications, approvals, notes, recordings };
}

/**
 * Deletes recording files for every call erased at the data subject's request in this organization.
 * Reports how many files were removed and how many could not be removed. Missing files do not
 * count. Keep removal failures in `left` with the reason. The caller decides whether to retry: the
 * routine throws and the queue retries. Remove `.part` before `.wav`. The call gets `ended_at`
 * before the voice process renames `.part` to `.wav`. If cleanup removes `.part` first, the rename
 * fails, the process logs the error, and the `.wav` never appears. If the rename already happened,
 * cleanup removes the `.wav` next. Either order removes the file in one pass without changing how
 * the call ends. Shortcut: each run scans all calls with `erased_at`; the count of calls erased at
 * a data subject's request is small. If the count grows, add `recording_erased_at` to scan only
 * pending rows.
 */
export async function removeErasedRecordings(db: Db, options: { dir: string; organizationId: string; now: Date }): Promise<{ removed: number; left: number; errors: string[] }> {
  const { dir, organizationId, now } = options;
  const ids = await withOrg(db, organizationId, (q) => q.many<{ id: string }>("select id from calls where erased_at is not null"));
  let removed = 0;
  const errors: string[] = [];
  for (const { id } of ids) {
    const file = recordingPath(dir, organizationId, id);
    for (const target of [`${file}.part`, file]) {
      try {
        await rm(target);
        removed += 1;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  const left = errors.length;
  if (removed > 0 || left > 0) await withOrg(db, organizationId, (q) => recordOrgEvent(q, "caller_recordings_erased", { removed, left }, now));
  return { removed, left, errors };
}
