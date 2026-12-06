import { enqueueTask, withOrg, withSystem, type ClaimedTask } from "@deskvoice/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCall, createOrganization, eventsOf, openTestDbs, secretKey, until } from "../test/helpers";
import { startRunner, type Runner, type Schedule } from "./runner";
import type { Routine } from "./types";

const { app, owner } = openTestDbs();
let org: string;

// The database has one shared queue. These tests run in 2003 to keep other suites' `run_at` times
// outside this test's window. Clear leftover past jobs before each test.
const t0 = new Date("2003-01-01T00:00:00Z");
let now = t0;
const clock = { now: () => now };

interface FakeTimer {
  fn: () => void;
  delayMs: number;
  cancelled: boolean;
}
let timers: FakeTimer[] = [];
const schedule: Schedule = (fn, delayMs) => {
  const timer: FakeTimer = { fn, delayMs, cancelled: false };
  timers.push(timer);
  return () => {
    timer.cancelled = true;
  };
};
const liveTimer = (): FakeTimer | undefined => timers.find((timer) => !timer.cancelled);
/** Advance the clock and fire the timer that was armed. */
function fire(timer: FakeTimer): void {
  now = new Date(now.getTime() + timer.delayMs);
  timer.cancelled = true;
  timer.fn();
}

let runners: Runner[] = [];
const start = async (routines: Routine[]): Promise<Runner> => {
  const runner = await startRunner({ db: app, clock, secretKey, schedule, routines: new Map(routines.map((routine) => [routine.kind, routine])) });
  runners.push(runner);
  return runner;
};

const enqueue = (kind: string, runAt: Date, callId?: string): Promise<string> => withOrg(app, org, (q) => enqueueTask(q, { kind, payload: { n: 1 }, callId, runAt }));
const taskRow = (id: string): Promise<{ status: string; attempts: number; last_error: string | null; run_at: Date } | null> =>
  withSystem(app, (q) => q.one("select status, attempts, last_error, run_at from tasks where id = $1", [id]));
const statusIs = (id: string, status: string) => async (): Promise<boolean> => (await taskRow(id))?.status === status;

beforeAll(async () => {
  org = await createOrganization(app, "runner");
});
beforeEach(async () => {
  now = t0;
  timers = [];
  await withSystem(app, (q) => q.exec("delete from tasks where run_at < '2004-01-01'"));
});
afterEach(async () => {
  await Promise.all(runners.map((runner) => runner.close()));
  runners = [];
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

describe("runner", () => {
  it("wakes on queue notification, runs the routine for the job type, and completes the task", async () => {
    const seen: ClaimedTask[] = [];
    await start([{ kind: "greet", run: async (task) => void seen.push(task) }]);
    const callId = await createCall(app, org, t0);

    const id = await enqueue("greet", t0, callId);
    await until(statusIs(id, "done"), "the task to be done");

    expect(seen).toEqual([{ id, organizationId: org, callId, kind: "greet", payload: { n: 1 }, attempts: 1 }]);
    // Write the event after the task completes.
    await until(async () => (await eventsOf(app, callId)).length === 1, "the task_finished event");
    expect(await eventsOf(app, callId)).toEqual([{ kind: "task_finished", at: t0, payload: { taskId: id, kind: "greet", outcome: "done", attempt: 1 } }]);
  });

  it("runs tasks already queued on startup", async () => {
    const id = await enqueue("greet", t0);
    await start([{ kind: "greet", run: async () => undefined }]);
    await until(statusIs(id, "done"), "the backlog to be drained");
  });

  it("sleeps until the scheduled time and claims the job when the clock reaches it", async () => {
    let ran = 0;
    await start([{ kind: "later", run: async () => void ran++ }]);
    const id = await enqueue("later", new Date(t0.getTime() + 60_000));

    await until(() => liveTimer()?.delayMs === 60_000, "a timer armed for the scheduled task");
    expect(ran).toBe(0);
    expect(await taskRow(id)).toMatchObject({ status: "queued", attempts: 0 });

    fire(liveTimer() as FakeTimer);
    await until(statusIs(id, "done"), "the scheduled task to run");
    expect(ran).toBe(1);
  });

  it("attempts three times with backoff and no notification, then marks failed", async () => {
    let runs = 0;
    await start([
      {
        kind: "flaky",
        run: async () => {
          runs += 1;
          throw new Error(`boom ${runs}`);
        },
      },
    ]);
    const callId = await createCall(app, org, t0);
    const id = await enqueue("flaky", t0, callId);

    for (const attempt of [1, 2]) {
      await until(async () => (await taskRow(id))?.last_error === `boom ${attempt}`, `attempt ${attempt} to fail`);
      const row = await taskRow(id);
      expect(row).toMatchObject({ status: "queued", attempts: attempt });
      // Only the timer wakes the runner for a retry, because rescheduling does not send a
      // notification.
      const delayMs = (row?.run_at.getTime() ?? 0) - now.getTime();
      expect(delayMs).toBeGreaterThan(0);
      await until(() => liveTimer()?.delayMs === delayMs, "the retry timer armed for the new run_at");
      const timer = liveTimer() as FakeTimer;
      fire(timer);
    }

    await until(statusIs(id, "failed"), "the task to be given up");
    expect(await taskRow(id)).toMatchObject({ status: "failed", attempts: 3, last_error: "boom 3" });
    expect(runs).toBe(3);
    await until(async () => (await eventsOf(app, callId)).length === 3, "the three task_finished events");
    expect((await eventsOf(app, callId)).map((event) => event.payload)).toEqual([
      { taskId: id, kind: "flaky", outcome: "retrying", attempt: 1, error: "boom 1" },
      { taskId: id, kind: "flaky", outcome: "retrying", attempt: 2, error: "boom 2" },
      { taskId: id, kind: "flaky", outcome: "failed", attempt: 3, error: "boom 3" },
    ]);
  });

  it("two runners never process the same task", async () => {
    const runs: string[] = [];
    const routine: Routine = {
      kind: "shared",
      run: async (task) => {
        runs.push(task.id);
        // Yield so a second runner has a chance to claim the task if it were eligible.
        await new Promise((resolve) => setImmediate(resolve));
      },
    };
    await start([routine]);
    await start([routine]);

    const ids = await Promise.all(Array.from({ length: 12 }, () => enqueue("shared", t0)));
    await until(async () => (await Promise.all(ids.map((id) => statusIs(id, "done")()))).every(Boolean), "all tasks to be done");

    expect([...runs].sort()).toEqual([...ids].sort());
  });

  it("for an unknown type, records a clear failure while the runner stays up", async () => {
    await start([{ kind: "known", run: async () => undefined }]);
    const unknown = await enqueue("mystery", t0);
    const known = await enqueue("known", t0);

    await until(statusIs(known, "done"), "the known task to run after the unknown one");
    expect(await taskRow(unknown)).toMatchObject({ status: "queued", attempts: 1, last_error: 'Unknown task kind "mystery": no file in src/routines handles it' });
  });

  it("on startup, requeues only the task that has been stuck running for more than 10 minutes", async () => {
    const stale = await enqueue("greet", new Date(t0.getTime() - 11 * 60_000));
    const recent = await enqueue("greet", new Date(t0.getTime() - 9 * 60_000));
    await withSystem(app, (q) => q.exec("update tasks set status = 'running', attempts = 1 where id = any($1)", [[stale, recent]]));

    await start([{ kind: "greet", run: async () => undefined }]);
    await until(statusIs(stale, "done"), "the stale task to be recovered and run");

    expect(await taskRow(stale)).toMatchObject({ status: "done", attempts: 2 });
    expect(await taskRow(recent)).toMatchObject({ status: "running", attempts: 1 });
    await withSystem(app, (q) => q.exec("delete from tasks where id = $1", [recent]));
  });

  it("on startup, deletes only the completed task older than 7 days", async () => {
    const day = 86_400_000;
    const oldDone = await enqueue("greet", new Date(t0.getTime() - 8 * day));
    const recentDone = await enqueue("greet", new Date(t0.getTime() - 6 * day));
    const oldFailed = await enqueue("greet", new Date(t0.getTime() - 8 * day));
    const oldCanceled = await enqueue("greet", new Date(t0.getTime() - 8 * day));
    const recentCanceled = await enqueue("greet", new Date(t0.getTime() - 6 * day));
    await withSystem(app, (q) => q.exec("update tasks set status = 'done' where id = any($1)", [[oldDone, recentDone]]));
    await withSystem(app, (q) => q.exec("update tasks set status = 'failed' where id = $1", [oldFailed]));
    await withSystem(app, (q) => q.exec("update tasks set status = 'canceled', last_error = 'organization_suspended' where id = any($1)", [[oldCanceled, recentCanceled]]));

    await start([{ kind: "greet", run: async () => undefined }]);

    expect(await taskRow(oldDone)).toBeNull();
    expect(await taskRow(recentDone)).toMatchObject({ status: "done" });
    // Clean up tasks cancelled on suspension (R8 slice 4b) along with completed tasks. Cancelled
    // tasks never run.
    expect(await taskRow(oldCanceled)).toBeNull();
    expect(await taskRow(recentCanceled)).toMatchObject({ status: "canceled", attempts: 0 });
    // Keep the failed job as a record that needs attention.
    expect(await taskRow(oldFailed)).toMatchObject({ status: "failed" });
  });

  it("when a suspended organization's task is due, schedules wakeup for the next eligible task instead of 0 ms", async () => {
    // R8 design, section 3.3. A cancellable task for a suspended organization remains due and
    // `queued` , but cannot be claimed. Unless the next waking time follows the `claimTask`
    // eligibility rule, the runner will wake at 0 ms forever.
    const suspended = await createOrganization(app, "runner-suspended");
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = $2, suspended_reason = 'teste do runner' where id = $1", [suspended, t0]));
    const parked = await withOrg(app, suspended, (q) => enqueueTask(q, { kind: "later", payload: {}, runAt: new Date(t0.getTime() - 60_000) }));
    // Queue the eligible task before startup. The NOTIFY from `enqueue` while the runner is live
    // can trigger a second pass. If `fire` advances the clock between `claimTask` and
    // `nextTaskRunAt` , that pass correctly arms for 0 ms because the eligible job is now due. The
    // assertion would fail even though the runner behaved correctly. Enqueue first so startup runs
    // the only pass.
    const next = await enqueue("later", new Date(t0.getTime() + 60_000));
    let ran = 0;
    await start([{ kind: "later", run: async () => void ran++ }]);

    await until(() => liveTimer()?.delayMs === 60_000, "a timer armed for the next eligible task");
    expect(timers.some((timer) => timer.delayMs === 0)).toBe(false);

    fire(liveTimer() as FakeTimer);
    await until(statusIs(next, "done"), "the eligible task to run");
    expect(ran).toBe(1);
    expect(await taskRow(parked)).toMatchObject({ status: "queued", attempts: 0 });
    // When another job is scheduled 10 minutes away, use that time for the next wakeup instead of 0
    // ms.
    const farther = await enqueue("later", new Date(t0.getTime() + 600_000));
    await until(() => liveTimer()?.delayMs === 540_000, "a timer armed for the farther eligible task");
    expect(timers.some((timer) => timer.delayMs === 0)).toBe(false);
    expect(await taskRow(farther)).toMatchObject({ status: "queued" });
  });

  it("runs the housekeeping routine for the suspended organization", async () => {
    const suspended = await createOrganization(app, "runner-suspended-guard");
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = $2, suspended_reason = 'teste do runner' where id = $1", [suspended, t0]));
    const guard = await withOrg(app, suspended, (q) => enqueueTask(q, { kind: "purge_transcripts", payload: {}, runAt: t0 }));
    const seen: string[] = [];
    await start([{ kind: "purge_transcripts", run: async (task) => void seen.push(task.organizationId) }]);
    await until(statusIs(guard, "done"), "the guard routine of the suspended organization to run");
    expect(seen).toEqual([suspended]);
  });

  it("close stops the timer and prevents further claims", async () => {
    const runner = await start([{ kind: "later", run: async () => undefined }]);
    await enqueue("later", new Date(t0.getTime() + 60_000));
    await until(() => liveTimer() !== undefined, "a timer armed");
    const armed = liveTimer() as FakeTimer;

    await runner.close();
    expect(timers.every((timer) => timer.cancelled)).toBe(true);

    // Neither a fired old timer nor a newly queued task starts work or arms a timer.
    now = new Date(t0.getTime() + 120_000);
    armed.fn();
    const late = await enqueue("later", t0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await taskRow(late)).toMatchObject({ status: "queued", attempts: 0 });
    expect(timers.every((timer) => timer.cancelled)).toBe(true);
  });
});
