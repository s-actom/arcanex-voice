// Monthly spending cap in the voice process (section 3.4 of R8, slice 7c,
// `docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md`). Covers three of four call
// entry points: carrier inbound, outbound, and browser. WhatsApp is covered by `whatsapp-calls.db.test.ts`
// with its fake WaCalls.
// Set the cap in `organization_limits` and spend in `usage_ledger` directly with the system role.
// `packages/core/src/spend-cap.db.test.ts` covers the panel and aggregation separately.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CALL_RECORDING_SETTING, INBOUND_LIMIT_SETTING, VOICEMAIL_ENABLED_SETTING, withOrg, withSystem, type Db, type OrgQuery } from "@deskvoice/core";
import { loadTools } from "@deskvoice/tools";
import type { VoiceEngine } from "@deskvoice/voice-engine";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { notificationsOf, putSetting } from "../../../packages/tools/test/helpers";
import { AsteriskCalls } from "./asterisk-transport";
import { inboundLimitReached, limitNoticedLately, SPEND_CAP_NOTICE } from "./inbound";
import { startOutboundCall } from "./outbound";
import { checkOutboundAllowed } from "./outbound-policy";
import { startVoiceServer, type VoiceServer } from "./server";
import { callOf, callsOf, createAgent, createOrganization, createPhoneNumber, createTrunk, eventsOf, fakeAri, fakeClock, ledgerOf, pricedSimulatedEngine, secretKey, t0, testSchedule, type FakeAri } from "./testing/db";
import { fakeAsterisk, waitFor, type FakeAsterisk } from "./testing/helpers";
import { unavailableNotice } from "./unavailable";

const { app, owner } = openTestDbs();
const TOKEN = "token-interno-de-teste";
const USER = "0c000000-0000-4000-8000-0000000000aa";
let scratch: string;
let server: VoiceServer | undefined;
const sockets: FakeAsterisk[] = [];

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "deskvoice-spend-cap-"));
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.socket.destroy();
  await server?.close();
  server = undefined;
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await app.close();
  await owner.close();
});

/** An organization with a trunk, a number, an optional agent for that number, and an all-day outbound policy. */
async function line(label: string, number: string, agent: { language?: string } | null = {}) {
  const organizationId = await createOrganization(app, `${label}-${randomUUID()}`);
  const agentId = agent ? await createAgent(app, organizationId, { language: agent.language, script: [{ expectUserAudio: 100_000 }] }) : null;
  const trunkId = await createTrunk(app, organizationId, { callerId: number });
  await createPhoneNumber(app, organizationId, trunkId, number, agentId);
  await withSystem(app, (q) =>
    q.exec("insert into outbound_policy (organization_id, enabled, window_start, window_end, timezone) values ($1, true, '00:00', '23:59', 'UTC')", [organizationId]),
  );
  return { organizationId, agentId, trunkId };
}

const capAt = (organizationId: string, cents: number) =>
  withSystem(app, (q) => q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents) values ($1, $2)", [organizationId, cents]));

/** Spending in `t0` from an older call in the same organization. */
async function spent(organizationId: string, microcents: number): Promise<void> {
  await withSystem(app, async (q) => {
    const call = await q.one<{ id: string }>(
      "insert into calls (organization_id, direction, channel, status, started_at, ended_at) values ($1, 'inbound', 'simulated', 'completed', $2, $2) returning id",
      [organizationId, new Date(t0.getTime() - 3_600_000)],
    );
    await q.exec("insert into usage_ledger (organization_id, call_id, engine, cost_cents, cost_microcents, at) values ($1, $2, 'simulated', round($3::numeric / 1000000)::int, $3, $4)", [
      organizationId,
      call?.id,
      microcents,
      new Date(t0.getTime() - 3_600_000),
    ]);
  });
}

/** Voice process with an engine that counts how often it opens. */
async function voice(clock = fakeClock(), db: Db = app): Promise<{ ari: FakeAri; opened: () => number; web: (body: object) => Promise<{ status: number; body: Record<string, unknown> }> }> {
  const simulated = pricedSimulatedEngine(60);
  let opened = 0;
  const counting: VoiceEngine = {
    ...simulated,
    id: "roteiro",
    label: "Motor de roteiro",
    connect(config, apiKey, options) {
      opened += 1;
      return simulated.connect(config, apiKey, options);
    },
  };
  const ari = fakeAri();
  const timers = testSchedule();
  server = await startVoiceServer({
    db,
    clock,
    engines: new Map([
      ["simulated", { ...counting, id: "simulated" }],
      ["roteiro", counting],
    ]),
    tools: await loadTools(),
    ari,
    secretKey,
    audioSocketPort: 0,
    internalPort: 0,
    webPort: 0,
    internalToken: TOKEN,
    trunksFile: path.join(scratch, `${randomUUID()}.conf`),
    publicIp: "203.0.113.10",
    host: "127.0.0.1",
    schedule: timers.schedule,
    resolveName: async () => ["192.0.2.53"],
    now: timers.now,
  });
  const internalPort = server.internalPort;
  const web = async (body: object) => {
    const response = await fetch(`http://127.0.0.1:${internalPort}/calls/web`, { method: "POST", headers: { "content-type": "application/json", "x-internal-token": TOKEN }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { ari, opened: () => opened, web };
}

let channels = 0;
/** An incoming trunk call opens AudioSocket in the dialplan with the UUID that voice set on the channel. */
async function ring(ari: FakeAri, trunkId: string, exten: string): Promise<{ callId: string; asterisk: FakeAsterisk }> {
  const channelId = `canal-${(channels += 1)}`;
  ari.emit({ type: "StasisStart", args: ["inbound"], channel: { id: channelId, name: `PJSIP/trunk-${trunkId}-00000001`, dialplan: { exten }, caller: { number: "31999998888" } } });
  const variable = await waitFor(() => ari.log.find((entry) => entry.startsWith(`set ${channelId} AUDIOSOCKET_UUID=`)), "AUDIOSOCKET_UUID on the channel");
  await waitFor(() => ari.log.includes(`continue ${channelId} deskvoice-audio,s`), "the channel to go to the audio context");
  const callId = variable.split("=")[1] ?? "";
  const asterisk = await fakeAsterisk(server?.audioSocketPort ?? 0);
  sockets.push(asterisk);
  asterisk.sendUuid(callId);
  return { callId, asterisk };
}

const heard = (asterisk: FakeAsterisk): Buffer => Buffer.concat(asterisk.frames.filter((frame) => frame.type === 0x10).map((frame) => frame.payload));
const panelNotices = async (organizationId: string) => (await notificationsOf(app, organizationId)).filter((notice) => notice.channel === "panel");

describe("monthly spending cap on a carrier call", { timeout: 120_000 }, () => {
  it("T1: without a cap, answers with the engine even after high monthly spending", async () => {
    const org = await line("cap-none", "+553130000001");
    await spent(org.organizationId, 9_000_000_000);
    const { ari, opened } = await voice();
    const answered = await ring(ari, org.trunkId, "553130000001");
    await waitFor(async () => (await callOf(app, answered.callId)).status === "in_progress", "the call in progress");
    expect(opened()).toBe(1);
  });

  it("T2: at the cap, plays the unavailable prompt, emits an event and notice, then hangs up without engine or voicemail; accepts 1 microcent below the cap", async () => {
    const capped = await line("cap-phone", "+553130000002", { language: "en-US" });
    await putSetting(app, capped.organizationId, VOICEMAIL_ENABLED_SETTING, true, false);
    await putSetting(app, capped.organizationId, CALL_RECORDING_SETTING, true, false);
    await capAt(capped.organizationId, 250);
    await spent(capped.organizationId, 249_999_999);
    const { ari, opened } = await voice();

    const below = await ring(ari, capped.trunkId, "553130000002");
    await waitFor(async () => (await callOf(app, below.callId)).status === "in_progress", "the call below the cap in progress");
    expect(opened()).toBe(1);

    await spent(capped.organizationId, 1);
    const refused = await ring(ari, capped.trunkId, "553130000002");
    expect(await callOf(app, refused.callId)).toMatchObject({ status: "refused", end_reason: "spend_cap_reached", agent_id: capped.agentId, ended_at: expect.any(Date) });
    expect(await withSystem(app, (q) => q.one("select voicemail from calls where id = $1", [refused.callId]))).toEqual({ voicemail: false });
    expect(await eventsOf(app, refused.callId)).toEqual([
      { kind: "call_refused", payload: { reason: "spend_cap_reached", capCents: 250, from: "+5531999998888", to: "+553130000002", dialed: "553130000002" } },
    ]);
    await waitFor(() => refused.asterisk.closed, "the AudioSocket to close after the notice");
    const notice = await unavailableNotice("en");
    expect(heard(refused.asterisk).subarray(0, notice.length).equals(notice)).toBe(true);
    expect(opened()).toBe(1);
    expect(await ledgerOf(app, refused.callId)).toEqual([]);
    expect(await panelNotices(capped.organizationId)).toEqual([expect.objectContaining({ call_id: refused.callId, body: SPEND_CAP_NOTICE("+553130000002", 250) })]);
    expect(SPEND_CAP_NOTICE("+553130000002", 250)).toContain("US$2.50");
    expect(SPEND_CAP_NOTICE("+553130000002", 250)).toContain("includes estimates");
  });

  it("T2: at the cap, refuses the same way for a number without an agent and with voicemail enabled", async () => {
    const capped = await line("cap-voicemail", "+553130000003", null);
    await putSetting(app, capped.organizationId, VOICEMAIL_ENABLED_SETTING, true, false);
    await putSetting(app, capped.organizationId, CALL_RECORDING_SETTING, true, false);
    await capAt(capped.organizationId, 0);
    const { ari, opened } = await voice();
    const refused = await ring(ari, capped.trunkId, "553130000003");
    expect(await callOf(app, refused.callId)).toMatchObject({ status: "refused", end_reason: "spend_cap_reached", agent_id: null });
    expect(await withSystem(app, (q) => q.one("select voicemail from calls where id = $1", [refused.callId]))).toEqual({ voicemail: false });
    await waitFor(() => refused.asterisk.closed, "the AudioSocket to close after the notice");
    expect(opened()).toBe(0);
  });

  it("T4: the cap for one organization does not affect another on the same process", async () => {
    const capped = await line("cap-iso-a", "+553130000004");
    const other = await line("cap-iso-b", "+553130000005");
    await capAt(capped.organizationId, 0);
    await capAt(other.organizationId, 100);
    await spent(capped.organizationId, 5_000_000_000);
    const { ari } = await voice();
    const refused = await ring(ari, capped.trunkId, "553130000004");
    expect(await callOf(app, refused.callId)).toMatchObject({ end_reason: "spend_cap_reached" });
    const answered = await ring(ari, other.trunkId, "553130000005");
    await waitFor(async () => (await callOf(app, answered.callId)).status === "in_progress", "the other organization's call in progress");
  });

  it("T5: two refusals in 10 minutes produce one notice independent of `inbound_limit_reached`, and another notice can be sent after 10 minutes", async () => {
    const capped = await line("cap-notice", "+553130000006");
    await capAt(capped.organizationId, 0);
    const clock = fakeClock();
    // A concurrency cap refusal and its notification 1 minute earlier.
    await withOrg(app, capped.organizationId, async (q) => {
      const call = await q.one<{ id: string }>(
        "insert into calls (organization_id, direction, channel, status, end_reason, started_at, ended_at) values ($1, 'inbound', 'phone', 'refused', 'inbound_limit_reached', $2, $2) returning id",
        [capped.organizationId, new Date(t0.getTime() - 60_000)],
      );
      await q.exec("insert into notifications (organization_id, call_id, channel, target, body, created_at) values ($1, $2, 'panel', null, 'ocupado', $3)", [capped.organizationId, call?.id, new Date(t0.getTime() - 60_000)]);
    });
    const { ari } = await voice(clock);
    const first = await ring(ari, capped.trunkId, "553130000006");
    clock.advance(9 * 60_000);
    const second = await ring(ari, capped.trunkId, "553130000006");
    expect(await callOf(app, second.callId)).toMatchObject({ end_reason: "spend_cap_reached" });
    expect((await panelNotices(capped.organizationId)).filter((notice) => notice.body.includes("monthly spending limit"))).toEqual([expect.objectContaining({ call_id: first.callId })]);
    // A monthly cap notice cannot suppress the concurrency notice. Each is tracked under its own
    // `end_reason`.
    await withOrg(app, capped.organizationId, async (q) => {
      expect(await limitNoticedLately(q, clock, "spend_cap_reached")).toBe(true);
    });
    clock.advance(2 * 60_000);
    const third = await ring(ari, capped.trunkId, "553130000006");
    expect((await panelNotices(capped.organizationId)).filter((notice) => notice.body.includes("monthly spending limit")).map((notice) => notice.call_id).sort()).toEqual([first.callId, third.callId].sort());
  });

  it("when suspended and at the cap, refuses with `organization_suspended` and sends no cap notice", async () => {
    // Verifier probe I1 by 2 (DESA-213) fails when the cap is checked before suspension.
    const capped = await line("cap-suspended", "+553130000096");
    await capAt(capped.organizationId, 0);
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = now(), suspended_reason = 'teste' where id = $1", [capped.organizationId]));
    const { ari } = await voice(fakeClock());
    const r = await ring(ari, capped.trunkId, "553130000096");
    expect(await callOf(app, r.callId)).toMatchObject({ status: "refused", end_reason: "organization_suspended" });
    expect(await panelNotices(capped.organizationId)).toEqual([]);
  });

  it("T5: a spending cap notice does not suppress a concurrent-call-cap notice", async () => {
    const org = await line("cap-notice-other", "+553130000007");
    const clock = fakeClock();
    await withOrg(app, org.organizationId, async (q) => {
      const call = await q.one<{ id: string }>(
        "insert into calls (organization_id, direction, channel, status, end_reason, started_at, ended_at) values ($1, 'inbound', 'phone', 'refused', 'spend_cap_reached', $2, $2) returning id",
        [org.organizationId, t0],
      );
      await q.exec("insert into notifications (organization_id, call_id, channel, target, body, created_at) values ($1, $2, 'panel', null, 'teto', $3)", [org.organizationId, call?.id, t0]);
      expect(await limitNoticedLately(q, clock)).toBe(false);
      expect(await limitNoticedLately(q, clock, "spend_cap_reached")).toBe(true);
    });
  });
});

describe("monthly spending cap on outbound calls", { timeout: 120_000 }, () => {
  it("T1/T2: dials without a cap or 1 microcent below it, and refuses at the cap before creating a channel or notice", async () => {
    const free = await line("cap-out-none", "+553130000010");
    const capped = await line("cap-out", "+553130000011");
    await spent(free.organizationId, 9_000_000_000);
    await capAt(capped.organizationId, 100);
    await spent(capped.organizationId, 99_999_999);
    const ari = fakeAri();
    const clock = fakeClock();
    const deps = { db: app, ari, clock, calls: new AsteriskCalls({ ari, db: app, clock, log: () => undefined }), log: () => undefined };

    expect(await startOutboundCall(deps, { organizationId: free.organizationId, agentId: free.agentId ?? "", toE164: "+5531911112222" })).toMatchObject({ callId: expect.any(String) });
    expect(await startOutboundCall(deps, { organizationId: capped.organizationId, agentId: capped.agentId ?? "", toE164: "+5531911112222" })).toMatchObject({ callId: expect.any(String) });
    expect(ari.originated).toHaveLength(2);

    await spent(capped.organizationId, 1);
    const refused = await startOutboundCall(deps, { organizationId: capped.organizationId, agentId: capped.agentId ?? "", toE164: "+5531911113333" });
    expect(refused).toMatchObject({ code: "spend_cap_reached" });
    expect(ari.originated).toHaveLength(2);
    expect((await callsOf(app, capped.organizationId)).filter((call) => call.end_reason === "spend_cap_reached")).toMatchObject([{ status: "refused" }]);
    expect(await panelNotices(capped.organizationId)).toEqual([]);
  });

  it("without a cap, reads limits once and adds no query for 7c (still 6)", async () => {
    // Slice 7c regression criterion: an organization with no cap gets no extra query per call. Read lock and
    // cap together from `organization_limits` and pass them to `spendCapReached`.
    const free = await line("cap-out-count", "+553130000013");
    await withSystem(app, (q) => q.exec("insert into organization_limits (organization_id, max_agents) values ($1, 5)", [free.organizationId]));
    const sql = await withOrg(app, free.organizationId, async (q) => {
      const seen: string[] = [];
      const counted = { organizationId: q.organizationId, one: (t: string, p?: unknown[]) => (seen.push(t), q.one(t, p)), many: (t: string, p?: unknown[]) => (seen.push(t), q.many(t, p)), exec: (t: string, p?: unknown[]) => (seen.push(t), q.exec(t, p)) } as OrgQuery;
      expect(await checkOutboundAllowed(counted, "+5531911112222", fakeClock())).toMatchObject({ allowed: true });
      return seen;
    });
    expect(sql.filter((text) => /organization_limits/.test(text))).toHaveLength(1);
    expect(sql.filter((text) => /usage_ledger/.test(text))).toEqual([]);
    expect(sql).toHaveLength(6);
  });

  it("checks suspension and outbound lock before the spending cap, and checks the cap before outbound policy", async () => {
    const capped = await line("cap-out-order", "+553130000012");
    await withSystem(app, (q) => q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents, outbound_allowed) values ($1, 0, false)", [capped.organizationId]));
    const clock = fakeClock();
    const decide = () => withOrg(app, capped.organizationId, (q) => checkOutboundAllowed(q, "+5531911112222", clock));
    expect(await decide()).toMatchObject({ allowed: false, code: "outbound_not_allowed" });
    await withSystem(app, (q) => q.exec("update organization_limits set outbound_allowed = true where organization_id = $1", [capped.organizationId]));
    await withSystem(app, (q) => q.exec("update outbound_policy set enabled = false where organization_id = $1", [capped.organizationId]));
    expect(await decide()).toMatchObject({ allowed: false, code: "spend_cap_reached" });
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = now(), suspended_reason = 'teste' where id = $1", [capped.organizationId]));
    expect(await decide()).toMatchObject({ allowed: false, code: "organization_suspended" });
  });
});

/**
 * The voice process's `Db` spies on application queries (`withOrg`), recording each query's text in order.
 * Clear it with `sql.length = 0` before the measured section.
 */
function countingDb(db: Db): { db: Db; sql: string[] } {
  const sql: string[] = [];
  const bound = <T extends object>(target: T, prop: string | symbol) => {
    const value = Reflect.get(target, prop) as unknown;
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  };
  const pool = new Proxy(db.pool, {
    get(target, prop) {
      if (prop !== "connect") return bound(target, prop);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(inner, key) {
            if (key !== "query") return bound(inner, key);
            return (text: string | { text: string }, ...rest: unknown[]) => {
              sql.push(typeof text === "string" ? text : text.text);
              return (inner.query as (...args: unknown[]) => unknown)(text, ...rest);
            };
          },
        });
      };
    },
  });
  return { db: { pool, systemPool: db.systemPool, close: () => db.close() }, sql };
}

describe("monthly spending cap on browser calls", { timeout: 120_000 }, () => {
  const MESSAGE = { code: "spend_cap_reached", message: "This organization reached its monthly spending cap. The installation administration can change the cap." };
  const webRows = (organizationId: string) =>
    withSystem(app, (q) => q.many<{ id: string; status: string; end_reason: string | null }>("select id, status, end_reason from calls where organization_id = $1 and channel = 'web' order by started_at, id", [organizationId]));
  const refusedRows = async (organizationId: string) => (await webRows(organizationId)).filter((row) => row.status === "refused");

  it("T1/T2: opens without a cap or at 1 microcent below it; at the cap records a refused row and `call_refused` with `spend_cap_reached`", async () => {
    const free = await createOrganization(app, `cap-web-none-${randomUUID()}`);
    const freeAgent = await createAgent(app, free, { engine: "roteiro" });
    const capped = await createOrganization(app, `cap-web-${randomUUID()}`);
    const cappedAgent = await createAgent(app, capped, { engine: "roteiro" });
    await spent(free, 9_000_000_000);
    await capAt(capped, 100);
    await spent(capped, 99_999_999);
    const clock = fakeClock();
    const { web } = await voice(clock);

    expect((await web({ organizationId: free, agentId: freeAgent, userId: USER })).status).toBe(200);
    expect((await web({ organizationId: capped, agentId: cappedAgent, userId: USER })).status).toBe(200);
    expect(await webRows(capped)).toMatchObject([{ status: "ringing" }]);
    expect(await refusedRows(free)).toEqual([]);

    await spent(capped, 1);
    const refused = await web({ organizationId: capped, agentId: cappedAgent, userId: USER });
    // The panel response predates the timeline event. Use the same code and copy without `callId`.
    expect(refused).toEqual({ status: 409, body: MESSAGE });
    const [row, ...others] = await refusedRows(capped);
    expect(others).toEqual([]);
    expect(await callOf(app, row?.id ?? "")).toMatchObject({
      status: "refused",
      end_reason: "spend_cap_reached",
      direction: "inbound",
      channel: "web",
      agent_id: cappedAgent,
      from_e164: null,
      to_e164: null,
      ended_at: clock.now(),
    });
    const events = await eventsOf(app, row?.id ?? "");
    expect(events).toEqual([{ kind: "call_refused", payload: { reason: "spend_cap_reached", channel: "web", userId: USER, capCents: 100 } }]);
    expect(JSON.stringify(events)).not.toMatch(/\+\d{8,}/);
    // This slice sends no panel notification because the person who clicked already saw the refusal.
    expect(await panelNotices(capped)).toEqual([]);
    // The refusal does not hold a concurrency slot. Remove the cap and two more calls open, making three
    // total.
    await withSystem(app, (q) => q.exec("update organization_limits set monthly_spend_cap_cents = null where organization_id = $1", [capped]));
    expect((await web({ organizationId: capped, agentId: cappedAgent, userId: USER })).status).toBe(200);
    expect((await web({ organizationId: capped, agentId: cappedAgent, userId: USER })).status).toBe(200);
    expect(await web({ organizationId: capped, agentId: cappedAgent, userId: USER })).toMatchObject({ status: 409, body: { code: "too_many_web_calls" } });
  });

  it("at the cap, an unknown agent still gets the same refusal and the call records a null `agent_id`", async () => {
    const capped = await createOrganization(app, `cap-web-noagent-${randomUUID()}`);
    const other = await createOrganization(app, `cap-web-other-${randomUUID()}`);
    const foreignAgent = await createAgent(app, other, { engine: "roteiro" });
    await capAt(capped, 0);
    const { web } = await voice();

    expect(await web({ organizationId: capped, agentId: randomUUID(), userId: USER })).toEqual({ status: 409, body: MESSAGE });
    expect(await web({ organizationId: capped, agentId: foreignAgent, userId: USER })).toEqual({ status: 409, body: MESSAGE });
    const rows = await refusedRows(capped);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(await callOf(app, row.id)).toMatchObject({ status: "refused", end_reason: "spend_cap_reached", agent_id: null });
    expect(await webRows(other)).toEqual([]);
  });

  it("only the cap creates a call row; below the cap `agent_disabled` and `agent_not_found` do not", async () => {
    const org = await createOrganization(app, `cap-web-disabled-${randomUUID()}`);
    const disabled = await createAgent(app, org, { engine: "roteiro", enabled: false });
    await capAt(org, 100);
    await spent(org, 99_999_999);
    const { web } = await voice();

    expect(await web({ organizationId: org, agentId: disabled, userId: USER })).toMatchObject({ status: 409, body: { code: "agent_disabled" } });
    expect(await web({ organizationId: org, agentId: randomUUID(), userId: USER })).toMatchObject({ status: 409, body: { code: "agent_not_found" } });
    expect(await webRows(org)).toEqual([]);
  });

  it("an uncapped browser call or one below the cap performs the same queries as before", async () => {
    // Regression criterion: no extra query for organizations without caps, and a refusal counts only toward
    // its own organization's spend.
    const free = await createOrganization(app, `cap-web-count-${randomUUID()}`);
    const freeAgent = await createAgent(app, free, { engine: "roteiro" });
    const below = await createOrganization(app, `cap-web-count-below-${randomUUID()}`);
    const belowAgent = await createAgent(app, below, { engine: "roteiro" });
    await capAt(below, 100);
    await spent(below, 99_999_999);
    const spy = countingDb(app);
    const { web } = await voice(fakeClock(), spy.db);

    const measured = async (body: object) => {
      spy.sql.length = 0;
      const response = await web(body);
      return { response, sql: [...spy.sql] };
    };
    const opened = await measured({ organizationId: free, agentId: freeAgent, userId: USER });
    expect(opened.response.status).toBe(200);
    // begin, set_config, organization_limits, agent, call, and commit, as before this slice.
    expect(opened.sql).toHaveLength(6);
    expect(opened.sql.filter((text) => /usage_ledger/.test(text))).toEqual([]);
    const disabledOne = await measured({ organizationId: free, agentId: randomUUID(), userId: USER });
    expect(disabledOne.response.body.code).toBe("agent_not_found");
    expect(disabledOne.sql).toHaveLength(5);

    const belowCap = await measured({ organizationId: below, agentId: belowAgent, userId: USER });
    expect(belowCap.response.status).toBe(200);
    expect(belowCap.sql).toHaveLength(8);
    expect(belowCap.sql.filter((text) => /usage_ledger/.test(text))).toHaveLength(1);
    expect(await refusedRows(free)).toEqual([]);
    expect(await refusedRows(below)).toEqual([]);
  });

  it("a refused call does not occupy a concurrent inbound slot", async () => {
    const org = await createOrganization(app, `cap-web-slot-${randomUUID()}`);
    const agentId = await createAgent(app, org, { engine: "roteiro" });
    await capAt(org, 0);
    await putSetting(app, org, INBOUND_LIMIT_SETTING, 1, false);
    const clock = fakeClock();
    const { web } = await voice(clock);
    expect(await web({ organizationId: org, agentId, userId: USER })).toEqual({ status: 409, body: MESSAGE });
    expect(await refusedRows(org)).toHaveLength(1);
    expect(await withOrg(app, org, (q) => inboundLimitReached(q, clock))).toEqual({ reached: false, limit: 1 });
    // Control: a ringing incoming carrier call with a number occupies the only slot.
    await withSystem(app, (q) =>
      q.exec("insert into calls (organization_id, direction, channel, from_e164, to_e164, status, started_at) values ($1, 'inbound', 'phone', '+5531999998888', '+553130000099', 'ringing', $2)", [org, clock.now()]),
    );
    expect(await withOrg(app, org, (q) => inboundLimitReached(q, clock))).toEqual({ reached: true, limit: 1 });
  });
});
