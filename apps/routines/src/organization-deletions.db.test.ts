// Exercises organization deletion (R8, slice 9b) through the real runner and an HTTP WAHA stub.
// packages/core/test/organization-deletion.db.test.ts covers the deletion rules. Here we verify
// wakeup at startup and on request, lookup of the WAHA session by name, and a 1-minute retry delay
// without busy looping when WAHA is unreachable.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { createAccount, requestOrganizationDeletion, withSystem } from "@deskvoice/core";
import { wahaSessionName } from "@deskvoice/tools";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startFakeWaha } from "../../../packages/tools/test/fake-waha";
import { createOrganization, openTestDbs, secretKey, until } from "../test/helpers";
import { DELETION_RETRY_MS } from "./organization-deletions";
import { startRunner, type Runner, type Schedule } from "./runner";

const { app, owner } = openTestDbs();
const waha = await startFakeWaha();

// Like runner.db.test.ts, this file uses the shared queue with its clock set in 2005.
const t0 = new Date("2005-01-01T00:00:00Z");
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
function fire(timer: FakeTimer): void {
  now = new Date(now.getTime() + timer.delayMs);
  timer.cancelled = true;
  timer.fn();
}

let recordings: string;
let actor: string;
let runners: Runner[] = [];
const start = async (wahaOptions = waha.options): Promise<Runner> => {
  const runner = await startRunner({ db: app, clock, secretKey, schedule, recordingsDir: recordings, waha: wahaOptions, routines: new Map([["routine_deletion_wake", { kind: "routine_deletion_wake", run: async () => undefined }]]) });
  runners.push(runner);
  return runner;
};

const exists = (target: string): Promise<boolean> =>
  stat(target).then(
    () => true,
    () => false,
  );
const sql = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> => withSystem(app, (q) => q.many<T>(text, params));
const orgExists = async (id: string): Promise<boolean> => (await sql("select 1 from organizations where id = $1", [id])).length === 1;
const logouts = (organizationId: string): number => waha.requests.filter((request) => request.method === "POST" && request.path === `/api/sessions/${wahaSessionName(organizationId)}/logout`).length;

/** A suspended organization with a recording and a WhatsApp session connected to the WAHA stub. */
async function suspendedOrg(label: string): Promise<{ id: string; name: string }> {
  const id = await createOrganization(app, `${label} ${randomUUID().slice(0, 8)}`);
  const name = (await sql<{ name: string }>("update organizations set suspended_at = $2, suspended_reason = 'teste da rotina de exclusão' where id = $1 returning name", [id, t0]))[0]?.name ?? "";
  await mkdir(path.join(recordings, id), { recursive: true });
  await writeFile(path.join(recordings, id, "call.wav"), "RIFF");
  waha.connect(wahaSessionName(id), "5531999998888");
  return { id, name };
}
const askToDelete = async (org: { id: string; name: string }): Promise<void> => {
  const result = await requestOrganizationDeletion(app, { organizationId: org.id, typedName: org.name, reason: "Contrato encerrado em novembro", accountId: actor, now });
  expect(result).toEqual({ ok: true });
};

beforeAll(async () => {
  recordings = await mkdtemp(path.join(tmpdir(), "deskvoice-routine-deletion-"));
  const id = await withSystem(app, (q) => createAccount(q, { email: `admin-${randomUUID()}@example.test`, passwordHash: "x" }));
  if (!id) throw new Error("account not created");
  actor = id;
  // A second active organization keeps the last-organization rule from blocking deletion.
  await createOrganization(app, "routine-deletion-keeps");
});
beforeEach(async () => {
  now = t0;
  timers = [];
  waha.sessions.clear();
  waha.requests.length = 0;
  waha.override("POST /api/sessions/x/logout", undefined);
  await sql("delete from tasks where run_at < '2006-01-01' returning id");
});
afterEach(async () => {
  await Promise.all(runners.map((runner) => runner.close()));
  runners = [];
});
afterAll(async () => {
  await rm(recordings, { recursive: true, force: true });
  await waha.stop();
  await app.close();
  await owner.close();
});

describe("the organization deletion routine", () => {
  it("finishes a tombstone left from before, when the runner starts: the WhatsApp session is logged out and the recordings go", async () => {
    const org = await suspendedOrg("rotina partida");
    await askToDelete(org);
    await start();
    await until(async () => !(await orgExists(org.id)), "the organization to be deleted");
    expect(waha.requests.filter((request) => request.path.includes(wahaSessionName(org.id))).map((request) => `${request.method} ${request.path}`)).toEqual([
      `POST /api/sessions/${wahaSessionName(org.id)}/logout`,
      `POST /api/sessions/${wahaSessionName(org.id)}/stop`,
      `DELETE /api/sessions/${wahaSessionName(org.id)}`,
    ]);
    expect(waha.sessions.has(wahaSessionName(org.id))).toBe(false);
    expect(await exists(path.join(recordings, org.id))).toBe(false);
  });

  it("wakes up on the request itself, with nothing in the queue", async () => {
    await start();
    // The startup pass finishes before the request. The fake timer never fires on its own. Only the
    // request notification wakes the runner from this point.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const org = await suspendedOrg("rotina pedido");
    await askToDelete(org);
    await until(async () => !(await orgExists(org.id)), "the organization to be deleted after the request");
    expect(logouts(org.id)).toBe(1);
  });

  it("with WAHA refusing, waits one minute without spinning, even when the queue wakes it before; then finishes", async () => {
    const org = await suspendedOrg("rotina WAHA fora");
    const logoutRoute = `POST /api/sessions/${wahaSessionName(org.id)}/logout`;
    waha.override(logoutRoute, { status: 500, body: { message: "boom" } });
    await askToDelete(org);
    await start();
    await until(() => liveTimer()?.delayMs === DELETION_RETRY_MS, "a timer armed one minute ahead");
    expect(logouts(org.id)).toBe(1);
    expect(timers.some((timer) => timer.delayMs < DELETION_RETRY_MS)).toBe(false);
    expect(await orgExists(org.id)).toBe(true);
    expect(await exists(path.join(recordings, org.id))).toBe(true);

    // A task wakes the runner before the minute is up. Deletion stays deferred.
    const keeps = (await sql<{ id: string }>("select id from organizations where deleting_at is null and suspended_at is null limit 1"))[0]?.id;
    now = new Date(t0.getTime() + 10_000);
    await sql("insert into tasks (organization_id, kind, payload, run_at, status) values ($1, 'routine_deletion_wake', '{}', $2, 'queued') returning id", [keeps, now]);
    await until(async () => (await sql("select 1 from tasks where kind = 'routine_deletion_wake' and status = 'done'")).length === 1, "the waking task to be done");
    await until(() => liveTimer()?.delayMs === DELETION_RETRY_MS - 10_000, "the timer armed for what is left of the minute");
    expect(logouts(org.id)).toBe(1);

    // The runner retries after one minute. WAHA is back and deletion completes.
    waha.override(logoutRoute, undefined);
    fire(liveTimer() as FakeTimer);
    await until(async () => !(await orgExists(org.id)), "the organization to be deleted once WAHA is back");
    expect(logouts(org.id)).toBe(2);
  });

  // Adjustment 1 of 9b covers an installer-generated key with WAHA down because its `whatsapp`
  // profile is disabled. A genuinely closed port makes the client report `unreachable` .
  it("with WAHA not running and nobody wanting WhatsApp, finishes; with someone wanting it, waits", async () => {
    const closed = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
    const off = { ...waha.options, baseUrl: `http://127.0.0.1:${closed}` };
    const wanted = await sql<{ id: string }>("update whatsapp_sessions set service_wanted = false where service_wanted returning id");
    try {
      const org = await suspendedOrg("rotina WAHA desligado");
      // A different organization still needs the service, so the routine waits.
      const other = await createOrganization(app, `rotina quer WhatsApp ${randomUUID().slice(0, 8)}`);
      await sql("insert into whatsapp_sessions (organization_id, session_name, service_wanted) values ($1, $2, true) returning id", [other, wahaSessionName(other)]);
      await askToDelete(org);
      await start(off);
      await until(() => liveTimer()?.delayMs === DELETION_RETRY_MS, "a timer armed one minute ahead");
      expect(await orgExists(org.id)).toBe(true);
      expect(await exists(path.join(recordings, org.id))).toBe(true);

      // No organization needs the service now. The next pass finishes deletion without WAHA.
      await sql("update whatsapp_sessions set service_wanted = false where organization_id = $1 returning id", [other]);
      fire(liveTimer() as FakeTimer);
      await until(async () => !(await orgExists(org.id)), "the organization to be deleted with WAHA not running");
      expect(await exists(path.join(recordings, org.id))).toBe(false);
      expect(logouts(org.id)).toBe(0);
    } finally {
      await sql("update whatsapp_sessions set service_wanted = true where id = any($1::uuid[]) returning id", [wanted.map((row) => row.id)]);
    }
  });
});
