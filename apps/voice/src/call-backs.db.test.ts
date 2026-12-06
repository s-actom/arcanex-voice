// Voice-side callback for a dropped call (design 2026-11-16-follow-up-da-ligacao-que-caiu, section 3.6,
// steps 3 to 5, slice 3). Review schedules it, the routine sets it to `due`, and this process creates the
// call only through `startOutboundCall`.
import {
  CALL_BACK_ATTEMPTS,
  CALL_BACK_EXPIRE_AFTER_MINUTES,
  CALL_BACK_INSTRUCTION,
  CALL_BACK_INTERVAL_MINUTES,
  CALL_BACK_MAX_ATTEMPTS,
  CALL_BACK_MIN_INTERVAL_MINUTES,
  CALL_BACK_REFUSAL_CODES,
  callBackFailedTitle,
  recordEvent,
  withOrg,
  withSystem,
  type ClaimedTask,
} from "@deskvoice/core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import callBackRoutine from "../../routines/src/routines/call_back";
import { reviewCall } from "../../routines/src/routines/review_call";
import type { RoutineDeps } from "../../routines/src/types";
import { AsteriskCalls } from "./asterisk-transport";
import { placeCallBack, startCallBacks, type CallBacks } from "./call-backs";
import { startCallSession } from "./call-session";
import type { OutboundDeps } from "./outbound";
import {
  callOf,
  createAgent,
  createOrganization,
  createPhoneNumber,
  createTrunk,
  eventsOf,
  fakeAri,
  fakeClock,
  kindsOf,
  manualEngine,
  manualTransport,
  sessionHarness,
  type AgentOptions,
  type SessionHarness,
} from "./testing/db";
import { waitFor } from "./testing/helpers";

const { app, owner } = openTestDbs();
let running: CallBacks | undefined;
let harness: SessionHarness | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  await harness?.approvals.close();
  harness = undefined;
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

const CALLER = "+5531988887777";
const LINE = "+553133334444";
const MINUTE = 60_000;

describe("callback constants (18/11 decision, DESA-121, request 1 = A)", () => {
  it("1 attempt after 30 minutes by default, at most 3 attempts, and no interval under 30 minutes", () => {
    expect(CALL_BACK_ATTEMPTS).toBe(1);
    expect(CALL_BACK_INTERVAL_MINUTES).toBe(30);
    expect(CALL_BACK_MAX_ATTEMPTS).toBe(3);
    expect(CALL_BACK_ATTEMPTS).toBeGreaterThanOrEqual(1);
    expect(CALL_BACK_ATTEMPTS).toBeLessThanOrEqual(CALL_BACK_MAX_ATTEMPTS);
    expect(CALL_BACK_INTERVAL_MINUTES).toBeGreaterThanOrEqual(CALL_BACK_MIN_INTERVAL_MINUTES);
  });

  it("the database rejects attempt 4 even if application code changes", async () => {
    const s = await scene("cb attempt cap");
    await expect(
      withOrg(app, s.organizationId, (q) =>
        q.exec("insert into call_backs (organization_id, origin_call_id, agent_id, to_e164, attempt, due_at, created_at) values ($1, $2, $3, $4, 4, $5, $5)", [s.organizationId, s.originId, s.agentId, CALLER, s.clock.now()]),
      ),
    ).rejects.toThrow(/call_backs_attempt_check/);
  });

  it("the database accepts every CALL_BACK_REFUSAL_CODES value, including outbound_not_allowed and spend_cap_reached, and rejects an unknown code", async () => {
    const s = await scene("cb refusal codes");
    expect(CALL_BACK_REFUSAL_CODES).toContain("outbound_not_allowed");
    expect(CALL_BACK_REFUSAL_CODES).toContain("spend_cap_reached");
    const id = await withSystem(app, (q) =>
      q.one<{ id: string }>(
        "insert into call_backs (organization_id, origin_call_id, agent_id, to_e164, attempt, due_at, status, refusal_code, created_at) values ($1, $2, $3, $4, 1, $5, 'refused', 'outbound_not_allowed', $5) returning id",
        [s.organizationId, s.originId, s.agentId, CALLER, s.clock.now()],
      ),
    );
    for (const code of CALL_BACK_REFUSAL_CODES) await withSystem(app, (q) => q.exec("update call_backs set refusal_code = $2 where id = $1", [id?.id, code]));
    await expect(withSystem(app, (q) => q.exec("update call_backs set refusal_code = 'phone_on_fire' where id = $1", [id?.id]))).rejects.toThrow(/call_backs_refusal_code_check/);
  });
});

/**
 * An organization with outbound calling enabled all day, a `call_back` agent with a number and trunk, and a
 * just-ended incoming call from `CALLER` that the agent answered and that dropped with an open turn.
 */
async function scene(label: string, agent: AgentOptions = {}) {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, agent);
  await withSystem(app, (q) => q.exec("update agents set drop_follow_up = 'call_back' where id = $1", [agentId]));
  const trunkId = await createTrunk(app, organizationId, { callerId: LINE });
  await createPhoneNumber(app, organizationId, trunkId, LINE, agentId);
  await withSystem(app, (q) => q.exec("insert into outbound_policy (organization_id, enabled, window_start, window_end, timezone) values ($1, true, '00:00', '23:59', 'UTC')", [organizationId]));
  const ari = fakeAri();
  const clock = fakeClock();
  const calls = new AsteriskCalls({ ari, db: app, clock, log: () => undefined });
  const deps: OutboundDeps = { db: app, ari, clock, calls, log: () => undefined };
  const origin = await withSystem(app, (q) =>
    q.one<{ id: string }>(
      `insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, end_reason, started_at, ended_at)
       values ($1, $2, 'inbound', 'phone', $3, $4, 'completed', 'caller_hangup', $5, $5) returning id`,
      [organizationId, agentId, CALLER, LINE, clock.now()],
    ),
  );
  const originId = origin?.id ?? "";
  await withOrg(app, organizationId, async (q) => {
    await recordEvent(q, originId, "call_answered", { engine: "simulated" }, clock.now());
    await recordEvent(q, originId, "call_ended", { status: "completed", reason: "caller_hangup", costCents: 0, seconds: 30, openTurn: "caller_waiting" }, clock.now());
  });
  const policy = (set: string) => withSystem(app, (q) => q.exec(`update outbound_policy set ${set} where organization_id = $1`, [organizationId]));
  const review = (callId: string) => withOrg(app, organizationId, (q) => reviewCall(q, callId, clock.now()));
  const rows = () =>
    withSystem(app, (q) =>
      q.many<{ id: string; status: string; result_call_id: string | null; refusal_code: string | null; attempt: number }>(
        "select id, status, result_call_id, refusal_code, attempt from call_backs where organization_id = $1 order by attempt",
        [organizationId],
      ),
    );
  /** Review schedules the callback. 30 minutes later, the routine moves the row to `due`. */
  async function due(): Promise<string> {
    expect(await review(originId)).toBe("call_back_scheduled");
    clock.advance(CALL_BACK_INTERVAL_MINUTES * MINUTE);
    const [row] = await rows();
    const routineTask: ClaimedTask = { id: crypto.randomUUID(), organizationId, callId: originId, kind: "call_back", payload: { callBackId: row?.id }, attempts: 1 };
    await callBackRoutine.run(routineTask, { db: app, clock } as unknown as RoutineDeps);
    expect((await rows())[0]?.status).toBe("due");
    return row?.id ?? "";
  }
  const place = (callBackId: string) => placeCallBack(deps, organizationId, callBackId);
  const results = async () => (await eventsOf(app, originId)).filter((event) => event.kind === "drop_follow_up_result").map((event) => event.payload);
  const followUps = () => withSystem(app, (q) => q.many<{ call_id: string | null; title: string }>("select call_id, title from follow_ups where organization_id = $1 order by created_at", [organizationId]));
  const outboundCalls = () =>
    withSystem(app, (q) =>
      q.many<{ id: string; status: string; end_reason: string | null; call_back_of: string | null; to_e164: string | null }>(
        "select id, status, end_reason, call_back_of, to_e164 from calls where organization_id = $1 and direction = 'outbound' order by started_at, id",
        [organizationId],
      ),
    );
  return { organizationId, agentId, trunkId, originId, ari, clock, calls, deps, policy, review, rows, due, place, results, followUps, outboundCalls };
}

describe("dialing a callback", { timeout: 120_000 }, () => {
  it("schedules, transitions to due, calls startOutboundCall with call_back_of, and creates a follow-up for an unanswered attempt without retrying", async () => {
    const s = await scene("cb path");
    const id = await s.due();
    await s.place(id);

    const [placed] = await s.outboundCalls();
    expect(placed).toMatchObject({ status: "ringing", call_back_of: s.originId, to_e164: CALLER });
    expect(s.ari.originated).toEqual([expect.objectContaining({ endpoint: `PJSIP/5531988887777@trunk-${s.trunkId}`, channelId: placed?.id })]);
    expect(await s.rows()).toEqual([expect.objectContaining({ status: "placed", result_call_id: placed?.id })]);
    expect(await s.results()).toEqual([{ action: "call_back_placed", attempt: 1, callId: placed?.id }]);

    // Nobody answers and the channel disappears without audio. Hang-up queues the review to write the
    // outcome on the original call.
    await s.calls.channelDestroyed(placed?.id ?? "", "NOANSWER");
    expect(await callOf(app, placed?.id ?? "")).toMatchObject({ status: "failed", end_reason: "no_answer" });
    expect(await kindsOf(app, placed?.id ?? "")).toEqual(["call_ended", "task_queued"]);
    expect(await s.review(placed?.id ?? "")).toBe("call_back_result");
    expect((await s.results())[1]).toEqual({ action: "call_back_not_answered", attempt: 1, callId: placed?.id, costCents: 0 });
    expect(await s.followUps()).toEqual([{ call_id: s.originId, title: callBackFailedTitle(CALLER, "not_answered") }]);
    expect(await s.rows()).toHaveLength(1);
    expect(s.ari.originated).toHaveLength(1);
  });

  // Check the policy at dialing time. Each case was allowed when scheduled.
  const refusals: Array<[string, string, (s: Awaited<ReturnType<typeof scene>>) => Promise<unknown>]> = [
    ["a política desligada", "outbound_disabled", (s) => s.policy("enabled = false")],
    ["fora da janela", "outside_window", (s) => s.policy("window_start = '00:00', window_end = '00:01', timezone = 'Pacific/Kiritimati'")],
    [
      "o teto diário da linha",
      "daily_cap_reached",
      async (s) => {
        await s.policy("daily_cap_per_line = 1");
        await withSystem(app, (q) =>
          q.exec("insert into calls (organization_id, agent_id, direction, channel, trunk_id, from_e164, to_e164, status, started_at) values ($1, $2, 'outbound', 'phone', $3, $4, '+5531900000001', 'completed', $5)", [
            s.organizationId,
            s.agentId,
            s.trunkId,
            LINE,
            s.clock.now(),
          ]),
        );
      },
    ],
    [
      "as tentativas por pessoa esgotadas",
      "attempts_exhausted",
      async (s) => {
        await s.policy("max_attempts_per_contact = 1");
        await withSystem(app, (q) =>
          q.exec("insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, started_at) values ($1, $2, 'outbound', 'phone', $3, $4, 'completed', $5)", [
            s.organizationId,
            s.agentId,
            LINE,
            CALLER,
            new Date(s.clock.now().getTime() - 2 * 24 * 60 * MINUTE),
          ]),
        );
      },
    ],
  ];
  for (const [what, code, change] of refusals) {
    it(`${what} between scheduling and dialing: refuses with ${code} without dialing and opens a fallback follow-up`, async () => {
      const s = await scene(`cb refused ${code}`);
      const id = await s.due();
      await change(s);
      await s.place(id);
      expect(s.ari.originated).toEqual([]);
      const refused = (await s.outboundCalls()).find((call) => call.call_back_of === s.originId);
      expect(refused).toMatchObject({ status: "refused", end_reason: code });
      expect(await kindsOf(app, refused?.id ?? "")).toEqual(["call_refused"]);
      expect(await s.rows()).toEqual([expect.objectContaining({ status: "refused", refusal_code: code, result_call_id: refused?.id })]);
      expect(await s.results()).toEqual([{ action: "call_back_refused", attempt: 1, callId: refused?.id, refusalCode: code }]);
      expect(await s.followUps()).toEqual([{ call_id: s.originId, title: callBackFailedTitle(CALLER, code as "outbound_disabled") }]);
    });
  }

  // Installation lock (R8, slice 7b, adjustment 1). A blocked callback goes through the outbound gate with
  // its own code instead of a telephony failure (`originate_failed`).
  it("an installation lock enabled between scheduling and dialing returns outbound_not_allowed, skips the dial, creates a follow-up, and emits no unexpected-code log", async () => {
    const s = await scene("cb installation lock");
    const id = await s.due();
    await withSystem(app, (q) => q.exec("insert into organization_limits (organization_id, outbound_allowed) values ($1, false)", [s.organizationId]));
    const logs: Array<{ level: string; message: string }> = [];
    await placeCallBack({ ...s.deps, log: (level, message) => void logs.push({ level, message }) }, s.organizationId, id);
    expect(s.ari.originated).toEqual([]);
    const refused = (await s.outboundCalls()).find((call) => call.call_back_of === s.originId);
    expect(refused).toMatchObject({ status: "refused", end_reason: "outbound_not_allowed" });
    expect(await s.rows()).toEqual([expect.objectContaining({ status: "refused", refusal_code: "outbound_not_allowed", result_call_id: refused?.id })]);
    expect(await s.results()).toEqual([{ action: "call_back_refused", attempt: 1, callId: refused?.id, refusalCode: "outbound_not_allowed" }]);
    const followUps = await s.followUps();
    expect(followUps).toEqual([{ call_id: s.originId, title: callBackFailedTitle(CALLER, "outbound_not_allowed") }]);
    expect(followUps[0]?.title).toContain("the installation administrator blocked");
    expect(logs.filter((entry) => entry.level === "error")).toEqual([]);
  });

  // Monthly spending limit (R8, slice 7c). A callback blocked by the cap uses the outbound gate's own
  // refusal code instead of a telephony failure (`originate_failed`).
  it("T7: monthly cap reached between scheduling and dialing returns spend_cap_reached, creates a follow-up, and makes no dial or unexpected-code log", async () => {
    const s = await scene("cb spend cap");
    const id = await s.due();
    await withSystem(app, (q) => q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents) values ($1, 0)", [s.organizationId]));
    const logs: Array<{ level: string; message: string }> = [];
    await placeCallBack({ ...s.deps, log: (level, message) => void logs.push({ level, message }) }, s.organizationId, id);
    expect(s.ari.originated).toEqual([]);
    const refused = (await s.outboundCalls()).find((call) => call.call_back_of === s.originId);
    expect(refused).toMatchObject({ status: "refused", end_reason: "spend_cap_reached" });
    expect(await s.rows()).toEqual([expect.objectContaining({ status: "refused", refusal_code: "spend_cap_reached", result_call_id: refused?.id })]);
    expect(await s.results()).toEqual([{ action: "call_back_refused", attempt: 1, callId: refused?.id, refusalCode: "spend_cap_reached" }]);
    const followUps = await s.followUps();
    expect(followUps).toEqual([{ call_id: s.originId, title: callBackFailedTitle(CALLER, "spend_cap_reached") }]);
    expect(followUps[0]?.title).toContain("monthly spending limit");
    expect(logs.filter((entry) => entry.level === "error")).toEqual([]);
  });

  it("adding a number to the do-not-call list between scheduling and dialing suppresses the call and creates no follow-up", async () => {
    const s = await scene("cb do not call later");
    const id = await s.due();
    await withSystem(app, (q) => q.exec("insert into do_not_call (organization_id, e164) values ($1, $2)", [s.organizationId, CALLER]));
    await s.place(id);
    expect(s.ari.originated).toEqual([]);
    expect(await s.rows()).toEqual([expect.objectContaining({ status: "refused", refusal_code: "do_not_call" })]);
    expect(await s.results()).toEqual([expect.objectContaining({ action: "call_back_refused", refusalCode: "do_not_call" })]);
    expect(await s.followUps()).toEqual([]);
  });

  it("if the agent is disabled at dial time, refuses before creating the call and records the code and follow-up", async () => {
    const s = await scene("cb agent disabled");
    const id = await s.due();
    await withSystem(app, (q) => q.exec("update agents set enabled = false where id = $1", [s.agentId]));
    await s.place(id);
    expect(s.ari.originated).toEqual([]);
    expect(await s.outboundCalls()).toEqual([]);
    expect(await s.rows()).toEqual([expect.objectContaining({ status: "refused", refusal_code: "agent_disabled", result_call_id: null })]);
    expect(await s.results()).toEqual([{ action: "call_back_refused", attempt: 1, refusalCode: "agent_disabled" }]);
    expect(await s.followUps()).toEqual([{ call_id: s.originId, title: callBackFailedTitle(CALLER, "agent_disabled") }]);
  });

  it("PBX originate_failed creates one follow-up and a later no_answer review creates no duplicate", async () => {
    const s = await scene("cb originate failed");
    const id = await s.due();
    s.ari.failing = true;
    await s.place(id);
    const [failed] = await s.outboundCalls();
    expect(failed).toMatchObject({ status: "failed", end_reason: "no_answer", call_back_of: s.originId });
    expect(await s.rows()).toEqual([expect.objectContaining({ status: "refused", refusal_code: "originate_failed", result_call_id: failed?.id })]);
    expect(await s.review(failed?.id ?? "")).toBe("skipped");
    expect(await s.results()).toEqual([{ action: "call_back_refused", attempt: 1, callId: failed?.id, refusalCode: "originate_failed" }]);
    expect(await s.followUps()).toEqual([{ call_id: s.originId, title: callBackFailedTitle(CALLER, "originate_failed") }]);
  });

  it("expires a row that was due for over 1 hour with the voice process down, creates a follow-up, and does not dial", async () => {
    const s = await scene("cb expired");
    const id = await s.due();
    s.clock.advance((CALL_BACK_EXPIRE_AFTER_MINUTES + 1) * MINUTE);
    await s.place(id);
    expect(s.ari.originated).toEqual([]);
    expect(await s.outboundCalls()).toEqual([]);
    expect(await s.rows()).toEqual([expect.objectContaining({ status: "expired" })]);
    expect(await s.results()).toEqual([{ action: "call_back_expired", attempt: 1 }]);
    expect(await s.followUps()).toEqual([{ call_id: s.originId, title: callBackFailedTitle(CALLER, "expired") }]);
  });

  it("three simultaneous claims from two voice processes produce one outbound dial", async () => {
    for (let round = 0; round < 5; round++) {
      const s = await scene(`cb race ${round}`);
      const id = await s.due();
      await Promise.all([s.place(id), s.place(id), s.place(id)]);
      expect(s.ari.originated, `round ${round}`).toHaveLength(1);
      expect(await s.outboundCalls()).toHaveLength(1);
      expect(await s.results()).toHaveLength(1);
    }
  });

  it("immediately skips a row locked by another process (skip locked) without waiting or dialing", async () => {
    const s = await scene("cb skip locked");
    const id = await s.due();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const other = withOrg(app, s.organizationId, async (q) => {
      await q.exec("select 1 from call_backs where id = $1 for update", [id]);
      locked();
      await held;
    });
    await isLocked;
    const outcome = await Promise.race([s.place(id).then(() => "returned"), new Promise((resolve) => setTimeout(() => resolve("waited"), 3000))]);
    release();
    await other;
    expect(outcome).toBe("returned");
    expect(s.ari.originated).toEqual([]);
    expect((await s.rows())[0]?.status).toBe("due");
    // Remove the lock so the next claim dials.
    await s.place(id);
    expect(s.ari.originated).toHaveLength(1);
  });

  it("avoids dialing twice after a process crashes because the attempted call already exists", async () => {
    const s = await scene("cb crash");
    const id = await s.due();
    await withSystem(app, (q) =>
      q.exec("insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, started_at, call_back_of) values ($1, $2, 'outbound', 'phone', $3, $4, 'ringing', $5, $6)", [
        s.organizationId,
        s.agentId,
        LINE,
        CALLER,
        s.clock.now(),
        s.originId,
      ]),
    );
    await s.place(id);
    expect(s.ari.originated).toEqual([]);
    expect((await s.rows())[0]).toMatchObject({ status: "placed", result_call_id: (await s.outboundCalls())[0]?.id });
  });
});

describe("a escuta do canal call_backs", { timeout: 120_000 }, () => {
  it("the routine notification wakes the voice process to dial", async () => {
    const s = await scene("cb listen");
    running = await startCallBacks(s.deps);
    await s.due();
    await waitFor(async () => s.ari.originated.length === 1, "the call-back to be placed");
    await waitFor(async () => (await s.rows())[0]?.status === "placed", "the row to be placed");
    expect((await s.outboundCalls())[0]).toMatchObject({ call_back_of: s.originId });
  });

  it("at startup, the sweep picks up the row that became due while the process was down", async () => {
    const s = await scene("cb sweep on start");
    await s.due();
    expect(s.ari.originated).toEqual([]);
    running = await startCallBacks(s.deps);
    await waitFor(async () => s.ari.originated.length === 1, "the swept call-back to be placed");
  });
});

describe("callback session", { timeout: 120_000 }, () => {
  async function session(label: string, agent: AgentOptions, callBack: boolean) {
    const s = await scene(label, { engine: "manual", ...agent });
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    harness = await sessionHarness(app, [manual.engine]);
    const call = await withSystem(app, (q) =>
      q.one<{ id: string }>(
        "insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, started_at, call_back_of) values ($1, $2, 'outbound', 'phone', $3, $4, 'ringing', $5, $6) returning id",
        [s.organizationId, s.agentId, LINE, CALLER, harness?.clock.now(), callBack ? s.originId : null],
      ),
    );
    const callId = call?.id ?? "";
    const transport = manualTransport();
    const started = startCallSession(harness.deps, { organizationId: s.organizationId, callId, agentId: s.agentId, transport });
    await waitFor(async () => manual.configs.length === 1, "the engine to connect");
    return { ...s, manual, callId, transport, started };
  }

  it("adds the fixed line to the instructions in the agent's language only during a callback", async () => {
    const pt = await session("cb line pt", { instructions: "Você é a recepção." }, true);
    expect(pt.manual.configs[0]?.instructions).toBe(`Você é a recepção.\n\n${CALL_BACK_INSTRUCTION["pt-BR"]}`);
    pt.transport.callerHangup();
    await pt.started.done;
    await harness?.approvals.close();

    const en = await session("cb line en", { instructions: "You are the front desk.", language: "en-US" }, true);
    expect(en.manual.configs[0]?.instructions).toBe(`You are the front desk.\n\n${CALL_BACK_INSTRUCTION.en}`);
    en.transport.callerHangup();
    await en.started.done;
    await harness?.approvals.close();

    const plain = await session("cb line plain", { instructions: "Você é a recepção." }, false);
    expect(plain.manual.configs[0]?.instructions).toBe("Você é a recepção.");
    plain.transport.callerHangup();
    await plain.started.done;
  });

  it("the callback gets the agent's spending cap and records its own cost on the result for the original call", async () => {
    const s = await session("cb ceiling", { costCeilingCents: 150 }, true);
    await withSystem(app, (q) =>
      q.exec("insert into call_backs (organization_id, origin_call_id, agent_id, to_e164, attempt, due_at, status, result_call_id, created_at) values ($1, $2, $3, $4, 1, $5, 'placed', $6, $5)", [
        s.organizationId,
        s.originId,
        s.agentId,
        CALLER,
        s.clock.now(),
        s.callId,
      ]),
    );
    await waitFor(async () => (await kindsOf(app, s.callId)).includes("call_answered"), "the call to be answered");
    s.manual.emit("usage", { seconds: 90 });
    await waitFor(async () => (await kindsOf(app, s.callId)).includes("cost_ceiling_reached"), "the ceiling");
    expect(harness?.timers.fire(6000)).toBe(1);
    expect(await s.started.done).toEqual({ status: "completed", endReason: "cost_ceiling", costCents: 150 });
    expect((await callOf(app, s.callId)).cost_cents).toBe(150);
    expect(await s.review(s.callId)).toBe("call_back_result");
    expect(await s.results()).toEqual([{ action: "call_back_answered", attempt: 1, callId: s.callId, costCents: 150 }]);
    expect(await s.followUps()).toEqual([]);
  });
});
