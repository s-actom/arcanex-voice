import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCall, createOrganization, openTestDbs, waitFor } from "../test/helpers";
import { claimTask, completeTask, enqueueTask, failTask, listenTasks, MAX_TASK_ATTEMPTS, organizationQueue, queueHealth } from "./queue";
import { withOrg } from "./with-org";

const { app, owner } = openTestDbs();
let org: string;

// All database files share one queue. This file uses 2001 so present-day `run_at` values from other tests
// are ineligible. Remove its old entries before each run.
const t0 = new Date("2001-01-01T00:00:00Z");
const plus = (ms: number): Date => new Date(t0.getTime() + ms);

beforeAll(async () => {
  org = await createOrganization(app, "queue");
});
beforeEach(async () => {
  await owner.pool.query("delete from tasks where run_at < '2002-01-01'");
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

const enqueue = (kind: string, runAt: Date, extra: { callId?: string; payload?: object } = {}): Promise<string> =>
  withOrg(app, org, (q) => enqueueTask(q, { kind, payload: extra.payload ?? {}, callId: extra.callId, runAt }));
const taskRow = async (id: string): Promise<Record<string, unknown> | undefined> =>
  (await owner.pool.query("select status, attempts, last_error, run_at from tasks where id = $1", [id])).rows[0];

describe("queue", () => {
  it("hands a task to exactly one of two concurrent claims", async () => {
    const id = await enqueue("race", t0);
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimTask(app, t0)));
    expect(claims.filter((claim) => claim !== null).map((claim) => claim?.id)).toEqual([id]);
    expect(await taskRow(id)).toMatchObject({ status: "running", attempts: 1 });
  });

  it("returns the claimed task with its organization, call and payload", async () => {
    const callId = await createCall(app, org, t0);
    const id = await enqueue("summarize_call", t0, { callId, payload: { tone: "short" } });
    expect(await claimTask(app, t0)).toEqual({ id, organizationId: org, callId, kind: "summarize_call", payload: { tone: "short" }, attempts: 1 });
    expect(await claimTask(app, t0)).toBeNull();
  });

  it("does not claim a task whose run_at is in the future", async () => {
    const id = await enqueue("later", plus(60_000));
    expect(await claimTask(app, t0)).toBeNull();
    expect(await claimTask(app, plus(59_999))).toBeNull();
    expect((await claimTask(app, plus(60_000)))?.id).toBe(id);
  });

  it("claims the oldest due task first", async () => {
    const second = await enqueue("b", plus(2000));
    const first = await enqueue("a", plus(1000));
    expect((await claimTask(app, plus(5000)))?.id).toBe(first);
    expect((await claimTask(app, plus(5000)))?.id).toBe(second);
  });

  it("defaults run_at to the moment of enqueueing", async () => {
    const id = await withOrg(app, org, (q) => enqueueTask(q, { kind: "now", payload: {} }));
    const row = await taskRow(id);
    // The insert uses the database clock via `now()`. Compare against that clock so tests do not depend on
    // the CI host’s date.
    const { rows } = await owner.pool.query<{ now: Date }>("select now() as now");
    expect(Math.abs((row?.run_at as Date).getTime() - (rows[0]?.now.getTime() ?? 0))).toBeLessThan(60_000);
    await owner.pool.query("delete from tasks where id = $1", [id]);
  });

  it("marks a completed task as done", async () => {
    const id = await enqueue("ok", t0);
    await claimTask(app, t0);
    await completeTask(app, id);
    expect(await taskRow(id)).toMatchObject({ status: "done", attempts: 1 });
    expect(await claimTask(app, plus(3_600_000))).toBeNull();
  });

  it("reschedules a failed task with growing delay and gives up after the last attempt", async () => {
    const id = await enqueue("flaky", t0);
    let now = t0;
    const delays: number[] = [];

    for (let attempt = 1; attempt < MAX_TASK_ATTEMPTS; attempt++) {
      expect((await claimTask(app, now))?.attempts).toBe(attempt);
      const outcome = await failTask(app, id, `error ${attempt}`, now);
      expect(outcome.status).toBe("queued");
      expect(await taskRow(id)).toMatchObject({ status: "queued", attempts: attempt, last_error: `error ${attempt}`, run_at: outcome.runAt });
      delays.push(outcome.runAt.getTime() - now.getTime());
      expect(await claimTask(app, new Date(outcome.runAt.getTime() - 1))).toBeNull();
      now = outcome.runAt;
    }
    expect(delays.every((delay) => delay > 0)).toBe(true);
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
    expect(new Set(delays).size).toBe(delays.length);

    expect((await claimTask(app, now))?.attempts).toBe(MAX_TASK_ATTEMPTS);
    expect((await failTask(app, id, "last error", now)).status).toBe("failed");
    expect(await taskRow(id)).toMatchObject({ status: "failed", attempts: MAX_TASK_ATTEMPTS, last_error: "last error" });
    expect(await claimTask(app, plus(365 * 86_400_000))).toBeNull();
  });

  it("refuses to complete or fail a task that is not running", async () => {
    const id = await enqueue("idle", t0);
    await expect(completeTask(app, id)).rejects.toThrow(/not running/);
    await expect(failTask(app, id, "x", t0)).rejects.toThrow(/not running/);
    expect(await taskRow(id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("wakes a listener when a task is enqueued, and stops when asked", async () => {
    let wakes = 0;
    const stop = await listenTasks(app, () => {
      wakes += 1;
    });
    await enqueue("wake", t0);
    await waitFor(() => wakes === 1, "the tasks notification");

    await stop();
    await enqueue("after stop", t0);
    // A second listener receives the new-task notification. The stopped listener does not.
    let later = 0;
    const stopLater = await listenTasks(app, () => {
      later += 1;
    });
    await enqueue("for the second listener", t0);
    await waitFor(() => later === 1, "the second listener");
    await stopLater();
    expect(wakes).toBe(1);
  });

  it("does not wake when the enqueueing transaction rolls back", async () => {
    let wakes = 0;
    const stop = await listenTasks(app, () => {
      wakes += 1;
    });
    await expect(
      withOrg(app, org, async (q) => {
        await enqueueTask(q, { kind: "ghost", payload: {}, runAt: t0 });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await enqueue("real", t0);
    await waitFor(() => wakes >= 1, "the tasks notification");
    await stop();
    expect(wakes).toBe(1);
  });

  it("health counts the processes listening to the queue, and stops counting the one that left", async () => {
    // Database files run serially and each closes its listeners, so the count starts at zero.
    expect((await queueHealth(app, t0)).listeners).toBe(0);
    const stop = await listenTasks(app, () => undefined);
    expect((await queueHealth(app, t0)).listeners).toBe(1);
    await stop();
    // Stopping destroys the connection. Postgres removes its session from the list shortly afterward.
    const deadline = performance.now() + 5000;
    while ((await queueHealth(app, t0)).listeners !== 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await queueHealth(app, t0)).listeners).toBe(0);
  });

  it("health reports since when the oldest due task waits, ignoring future, running and finished ones", async () => {
    expect((await queueHealth(app, t0)).oldestDueAt).toBeNull();
    await enqueue("later", plus(60_000));
    expect((await queueHealth(app, t0)).oldestDueAt).toBeNull();
    const done = await enqueue("done", plus(-120_000));
    await claimTask(app, plus(-120_000));
    await completeTask(app, done);
    const waiting = plus(-60_000);
    await enqueue("waiting", waiting);
    await enqueue("newer", plus(-1000));
    expect((await queueHealth(app, t0)).oldestDueAt).toEqual(waiting);
    await claimTask(app, t0);
    expect((await queueHealth(app, t0)).oldestDueAt).toEqual(plus(-1000));
  });

  it("does not claim the task of a suspended organization, and leaves it queued; the other organization's task runs", async () => {
    // R8 design section 3.3: suspended organizations cannot claim queued tasks. Leave the task intact here.
    // The suspension transaction in slice 4b handles cancellation.
    const suspended = await createOrganization(app, "queue-suspended");
    await owner.pool.query("update organizations set suspended_at = $2, suspended_reason = 'teste da fatia 4a' where id = $1", [suspended, t0]);
    const parked = await withOrg(app, suspended, (q) => enqueueTask(q, { kind: "follow_up_call", payload: {}, runAt: plus(-60_000) }));
    const runs = await enqueue("summarize_call", t0);

    expect((await claimTask(app, t0))?.id).toBe(runs);
    expect(await claimTask(app, t0)).toBeNull();
    expect(await taskRow(parked)).toMatchObject({ status: "queued", attempts: 0, last_error: null, run_at: plus(-60_000) });
    // A deliberately delayed task does not make the Health view report a stuck queue.
    expect((await queueHealth(app, t0)).oldestDueAt).toBeNull();

    // Remove the suspension marker and the same task becomes eligible without recreating it.
    await owner.pool.query("update organizations set suspended_at = null, suspended_reason = null where id = $1", [suspended]);
    expect((await queueHealth(app, t0)).oldestDueAt).toEqual(plus(-60_000));
    expect(await claimTask(app, t0)).toMatchObject({ id: parked, organizationId: suspended });
  });

  it("counts, per organization, the late queued tasks and the ones that failed in the last 24 hours (by their last run_at)", async () => {
    const mine = await createOrganization(app, "queue-overview-mine");
    const theirs = await createOrganization(app, "queue-overview-theirs");
    const put = async (organization: string, status: string, runAt: Date): Promise<void> => {
      const id = await withOrg(app, organization, (q) => enqueueTask(q, { kind: "summarize_call", payload: {}, runAt }));
      await owner.pool.query("update tasks set status = $2 where id = $1", [id, status]);
    };
    const hour = 3_600_000;
    await put(mine, "queued", plus(-5 * 60_000)); // em atraso
    await put(mine, "queued", plus(-1)); // em atraso
    await put(mine, "queued", plus(60_000)); // still not due
    await put(mine, "failed", plus(-23 * hour)); // Within the last 24 hours.
    await put(mine, "failed", plus(-25 * hour)); // antes
    await put(mine, "done", plus(-hour));
    await put(theirs, "queued", plus(-hour));
    await put(theirs, "failed", plus(-hour));
    await put(theirs, "failed", plus(-2 * hour));

    expect(await withOrg(app, mine, (q) => organizationQueue(q, t0))).toEqual({ late: 2, failedLast24h: 1 });
    expect(await withOrg(app, theirs, (q) => organizationQueue(q, t0))).toEqual({ late: 1, failedLast24h: 2 });
  });
});
