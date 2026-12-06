import { claimTask, completeTask, failTask, listenTasks, nextTaskRunAt, recordEvent, withOrg, withSystem, type ClaimedTask } from "@deskvoice/core";
import type { Logger } from "./log";
import { createOrganizationDeletions } from "./organization-deletions";
import type { Routine, RoutineDeps } from "./types";

/**
 * Schedules `fn` for `delayMs` in the future and returns a cancel callback. Injectable so tests
 * need not wait for wall-clock time.
 */
export type Schedule = (fn: () => void, delayMs: number) => () => void;

export interface RunnerOptions extends RoutineDeps {
  routines: Map<string, Routine>;
  schedule?: Schedule;
  log?: Logger;
  /**
   * The queue listener dropped and the runner will no longer wake on its own. Without this
   * callback, the error terminates the process.
   */
  onFatal?: (error: Error) => void;
}

export interface Runner {
  /** Stops claiming jobs, waits for the current one to finish, and removes any timer. */
  close(): Promise<void>;
}

const STALE_RUNNING_MINUTES = 10;
const DONE_RETENTION_DAYS = 7;
const RETRY_AFTER_ERROR_MS = 5000;
// Largest delay `setTimeout` accepts. For a job farther away, the timer just rearms.
const MAX_TIMER_MS = 2 ** 31 - 1;

const realSchedule: Schedule = (fn, delayMs) => {
  const timer = setTimeout(fn, delayMs);
  return () => clearTimeout(timer);
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Wakes on queue NOTIFY or at the next scheduled time. Processes one task at a time without
 * polling.
 */
export async function startRunner(options: RunnerOptions): Promise<Runner> {
  const { db, clock, routines } = options;
  const schedule = options.schedule ?? realSchedule;
  const log: Logger = options.log ?? (() => undefined);
  let closed = false;
  let wakeRequested = false;
  let draining: Promise<void> | undefined;
  let cancelTimer: (() => void) | undefined;
  const deletions = createOrganizationDeletions(options, log);

  const arm = (delayMs: number | undefined): void => {
    cancelTimer?.();
    cancelTimer = undefined;
    if (delayMs === undefined || closed) return;
    cancelTimer = schedule(wake, Math.min(Math.max(delayMs, 0), MAX_TIMER_MS));
  };

  async function execute(task: ClaimedTask): Promise<void> {
    let error: string | undefined;
    try {
      const routine = routines.get(task.kind);
      if (!routine) throw new Error(`Unknown task kind ${JSON.stringify(task.kind)}: no file in src/routines handles it`);
      await routine.run(task, options);
    } catch (cause) {
      error = messageOf(cause);
    }

    let outcome: "done" | "retrying" | "failed" = "done";
    if (error === undefined) await completeTask(db, task.id);
    else outcome = (await failTask(db, task.id, error, clock.now())).status === "queued" ? "retrying" : "failed";
    log(error === undefined ? "info" : "error", "task finished", { taskId: task.id, kind: task.kind, attempt: task.attempts, outcome, error });

    const { callId } = task;
    if (callId === null) return;
    try {
      await withOrg(db, task.organizationId, (q) =>
        recordEvent(q, callId, "task_finished", { taskId: task.id, kind: task.kind, outcome, attempt: task.attempts, ...(error !== undefined && { error }) }, clock.now()),
      );
    } catch (cause) {
      // The task outcome has already been stored. An incomplete timeline does not justify rerunning
      // it.
      log("error", "could not record task_finished", { taskId: task.id, error: messageOf(cause) });
    }
  }

  async function drain(): Promise<void> {
    while (wakeRequested && !closed) {
      wakeRequested = false;
      try {
        // Finishes deletions for organizations with a tombstone (R8 slice 9b) at startup and on
        // each pass before claiming jobs. Wait 1 minute to retry when WAHA is down.
        const deletionIn = await deletions.run();
        for (let task = await claimTask(db, clock.now()); task !== null && !closed; task = await claimTask(db, clock.now())) {
          await execute(task);
        }
        // Scheduled tasks, including retries, send no notification when due. Wait for the next
        // claimable task. Tasks from suspended organizations can remain deferred.
        const next = await nextTaskRunAt(db);
        const taskIn = next ? next.getTime() - clock.now().getTime() : undefined;
        arm(deletionIn === undefined ? taskIn : Math.min(taskIn ?? deletionIn, deletionIn));
      } catch (cause) {
        log("error", "queue pass failed; will retry", { error: messageOf(cause) });
        arm(RETRY_AFTER_ERROR_MS);
      }
    }
  }

  function wake(): void {
    if (closed) return;
    wakeRequested = true;
    draining ??= drain().finally(() => {
      draining = undefined;
    });
  }

  // Requeues tasks left `running` when a process dies. shortcut: `tasks` does not track claim time,
  // so age uses `run_at` . An overdue task more than 10 minutes old can be requeued just after
  // another runner claims it. All routines must be safe to repeat. To remove the ambiguity, have
  // `claimTask` write a `claimed_at` column.
  const recovered = await withSystem(db, (q) =>
    q.exec(`update tasks set status = 'queued', run_at = $1 where status = 'running' and run_at < $1::timestamptz - make_interval(mins => $2)`, [clock.now(), STALE_RUNNING_MINUTES]),
  );
  if (recovered > 0) log("info", "stale running tasks returned to the queue", { count: recovered });

  // Cheap startup cleanup. Removes completed or cancelled tasks older than 7 days, using `run_at`
  // because that is the stored timestamp.
  const purged = await withSystem(db, (q) =>
    q.exec(`delete from tasks where status in ('done', 'canceled') and run_at < $1::timestamptz - make_interval(days => $2)`, [clock.now(), DONE_RETENTION_DAYS]),
  );
  if (purged > 0) log("info", "old finished tasks deleted", { count: purged });

  const stopListening = await listenTasks(db, wake, options.onFatal);
  wake();

  return {
    async close() {
      closed = true;
      arm(undefined);
      await stopListening();
      await draining;
    },
  };
}
