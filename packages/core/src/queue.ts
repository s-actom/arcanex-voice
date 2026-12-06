import { countListeners, listen } from "./db";
import { storableJsonText } from "./storable";
import type { ClaimedTask, Db, OrgQuery } from "./types";
import { withSystem } from "./with-org";

/** Maximum attempts per task. After that it stays `failed`. */
export const MAX_TASK_ATTEMPTS = 3;
// Retry backoff: 30 s after the first failure and 2 min after the second.
const RETRY_BASE_SECONDS = 30;
const RETRY_FACTOR = 4;

/** Queues a task in the transaction's organization. Omit `runAt` for immediate eligibility. */
export async function enqueueTask(q: OrgQuery, task: { kind: string; payload: object; callId?: string; runAt?: Date }): Promise<string> {
  const row = await q.one<{ id: string }>(
    "insert into tasks (organization_id, call_id, kind, payload, run_at) values ($1, $2, $3, $4, coalesce($5::timestamptz, now())) returning id",
    [q.organizationId, task.callId ?? null, task.kind, storableJsonText(task.payload), task.runAt ?? null],
  );
  if (!row) throw new Error(`Task ${task.kind} was not enqueued`);
  return row.id;
}

/**
 * Effect of organization suspension on each task type (R8 design, section 3.3). The queue
 * (`claimTask`, `nextTaskRunAt`, `queueHealth`) and suspension flow (`suspendOrganization`,
 * `reactivateOrganization`) read the same constant. A test requires every routine under
 * `apps/routines/src/routines` to be listed.
 * - `keeps_running`: runs during suspension and is never canceled. It incurs no spend, contacts
 *   nobody externally, and enforces retention and caller erasure requests without waiting for the
 *   organization. Retention routines reschedule themselves, so canceling one would break its chain.
 * - `canceled`: acts for the organization or incurs spend. It stays idle while suspended and is
 *   canceled on suspension and reactivation with `organization_suspended`. It does not resume
 *   automatically. An unknown type counts as `canceled` so a suspended organization cannot act by
 *   default.
 */
export const TASK_KIND_ON_SUSPENSION = {
  purge_transcripts: "keeps_running",
  purge_caller_notes: "keeps_running",
  erase_recordings: "keeps_running",
  expire_approval: "keeps_running",
  // Support access can end even while the organization is suspended because supporting that
  // organization is its purpose.
  end_support_access: "keeps_running",
  classify_call_outcome: "canceled",
  call_back: "canceled",
  deliver_crm_note: "canceled",
  deliver_notification: "canceled",
  deliver_webhook: "canceled",
  follow_up: "canceled",
  review_call: "canceled",
  summarize_call: "canceled",
  transcribe_call: "canceled",
} as const satisfies Record<string, "keeps_running" | "canceled">;

/** Task types that continue while the organization is suspended. */
export const KEEPS_RUNNING_WHEN_SUSPENDED: readonly string[] = Object.entries(TASK_KIND_ON_SUSPENSION)
  .filter(([, side]) => side === "keeps_running")
  .map(([kind]) => kind);

/** `last_error` for a task canceled during suspension. */
export const TASK_CANCELED_BY_SUSPENSION = "organization_suspended";

// Eligibility for a `queued` task: the organization is active or the type can run during
// suspension. A cancelable task from a suspended organization stays `queued` without running.
// Suspension and reactivation cancel it in their own transactions. `$1` is
// `KEEPS_RUNNING_WHEN_SUSPENDED`.
const ELIGIBLE = "(tasks.kind = any($1::text[]) or not exists (select 1 from organizations o where o.id = tasks.organization_id and o.suspended_at is not null))";

/**
 * Claims the oldest eligible task across active organizations, or returns `null`. `skip locked`
 * prevents two processes from claiming the same task.
 */
export async function claimTask(db: Db, now: Date): Promise<ClaimedTask | null> {
  const row = await withSystem(db, (q) =>
    q.one<{ id: string; organization_id: string; call_id: string | null; kind: string; payload: Record<string, unknown>; attempts: number }>(
      `update tasks set status = 'running', attempts = attempts + 1
        where id = (select id from tasks where status = 'queued' and run_at <= $2 and ${ELIGIBLE}
                     order by run_at, created_at for update skip locked limit 1)
        returning id, organization_id, call_id, kind, payload, attempts`,
      [KEEPS_RUNNING_WHEN_SUSPENDED, now],
    ),
  );
  return row && { id: row.id, organizationId: row.organization_id, callId: row.call_id, kind: row.kind, payload: row.payload, attempts: row.attempts };
}

/**
 * When the queue consumer should wake again: earliest `run_at` that `claimTask` could claim, or
 * `null` if there is none. Use the same eligibility rule. An overdue task in a suspended
 * organization would otherwise keep waking the consumer at 0 ms.
 */
export async function nextTaskRunAt(db: Db): Promise<Date | null> {
  const row = await withSystem(db, (q) => q.one<{ at: Date | null }>(`select min(run_at) as at from tasks where status = 'queued' and ${ELIGIBLE}`, [KEEPS_RUNNING_WHEN_SUSPENDED]));
  return row?.at ?? null;
}

export async function completeTask(db: Db, taskId: string): Promise<void> {
  const updated = await withSystem(db, (q) => q.exec("update tasks set status = 'done', last_error = null where id = $1 and status = 'running'", [taskId]));
  if (updated !== 1) throw new Error(`Task ${taskId} is not running: cannot complete it`);
}

/**
 * Records failure of a claimed task. If attempts remain, returns it to the queue with backoff and
 * returns `runAt` so the consumer knows when to wake, since rescheduling does not notify. After the
 * last attempt it stays `failed`.
 */
export async function failTask(db: Db, taskId: string, error: string, now: Date): Promise<{ status: "queued" | "failed"; runAt: Date }> {
  const row = await withSystem(db, (q) =>
    q.one<{ status: "queued" | "failed"; run_at: Date }>(
      `update tasks set last_error = $2,
              status = case when attempts >= $3 then 'failed' else 'queued' end,
              run_at = case when attempts >= $3 then run_at
                            else $4::timestamptz + make_interval(secs => $5 * power($6::int, attempts - 1)) end
        where id = $1 and status = 'running'
        returning status, run_at`,
      [taskId, error, MAX_TASK_ATTEMPTS, now, RETRY_BASE_SECONDS, RETRY_FACTOR],
    ),
  );
  if (!row) throw new Error(`Task ${taskId} is not running: cannot fail it`);
  return { status: row.status, runAt: row.run_at };
}

/**
 * Queue statistics for the transaction's organization in the installation overview (R8 design,
 * section 3.7). `late` counts `queued` tasks past `run_at`. `failedLast24h` counts `failed` tasks
 * with `run_at` in the last 24 hours. `tasks` does not store a failure time. `failTask` preserves
 * the scheduled `run_at` of the final attempt, so the difference between that and actual failure
 * time grows with queue delay.
 */
export async function organizationQueue(q: OrgQuery, now: Date): Promise<{ late: number; failedLast24h: number }> {
  const row = await q.one<{ late: number; failed: number }>(
    `select count(*) filter (where status = 'queued' and run_at <= $1)::int as late,
            count(*) filter (where status = 'failed' and run_at >= $1::timestamptz - interval '24 hours')::int as failed
       from tasks`,
    [now],
  );
  return { late: row?.late ?? 0, failedLast24h: row?.failed ?? 0 };
}

const TASKS_CHANNEL = "tasks";

/**
 * Wakes the queue consumer on commit of `q` without enqueuing a task. Organization deletion uses
 * this for its deletion marker. The finishing routine runs on each runner loop. A queued task would
 * belong to the organization and disappear when deletion cascaded.
 */
export async function wakeTaskRunner(q: OrgQuery): Promise<void> {
  await q.exec("select pg_notify($1, '')", [TASKS_CHANNEL]);
}

/** Calls `onWake` when a task is queued and returns the function to unsubscribe. */
export function listenTasks(db: Db, onWake: () => void, onError?: (error: Error) => void): Promise<() => Promise<void>> {
  return listen(db, TASKS_CHANNEL, () => onWake(), onError);
}

/**
 * Installation-wide queue health measures active listeners and the age of the oldest overdue task
 * nobody claimed. A healthy queue claims overdue tasks promptly. Only routines listen to `tasks`,
 * while the panel listens to `call_events` and voice to `approvals`. A listener confirms the
 * routines process is alive and connected. The process runs one task at a time, so if it gets stuck
 * in a routine, the next overdue task waits and health fails after 10 minutes. A heartbeat could
 * detect a stuck routine when there is no other overdue task, but this check cannot because nothing
 * is delayed. Ignore intentionally paused, cancelable tasks from suspended organizations. Include
 * tasks that must keep running during suspension.
 */
export async function queueHealth(db: Db, now: Date): Promise<{ listeners: number; oldestDueAt: Date | null }> {
  const listeners = await countListeners(db, TASKS_CHANNEL);
  const row = await withSystem(db, (q) =>
    q.one<{ at: Date | null }>(`select min(run_at) as at from tasks where status = 'queued' and run_at <= $2 and ${ELIGIBLE}`, [KEEPS_RUNNING_WHEN_SUSPENDED, now]),
  );
  return { listeners, oldestDueAt: row?.at ?? null };
}
