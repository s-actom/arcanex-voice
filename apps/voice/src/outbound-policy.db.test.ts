import { withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { AsteriskCalls } from "./asterisk-transport";
import { startOutboundCall } from "./outbound";
import { checkOutboundAllowed, type OutboundDecision, type OutboundLine } from "./outbound-policy";
import { callsOf, createAgent, createOrganization, createPhoneNumber, createTrunk, eventsOf, fakeAri, fakeClock } from "./testing/db";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const TO = "+5531999998888";
// 10/05/2030 15:00 UTC is 12:00 in São Paulo (UTC-3).
const NOON_SP = new Date("2030-05-10T15:00:00Z");
const at = (iso: string) => ({ now: () => new Date(iso) });

async function organization(label: string, policy: Record<string, unknown> | null = {}): Promise<string> {
  const id = await createOrganization(app, label);
  if (policy) {
    const columns = { enabled: true, ...policy };
    const names = Object.keys(columns);
    await withSystem(app, (q) =>
      q.exec(`insert into outbound_policy (organization_id, ${names.join(", ")}) values ($1, ${names.map((_, index) => `$${index + 2}`).join(", ")})`, [id, ...Object.values(columns)]),
    );
  }
  return id;
}

const check = (organizationId: string, to: string, now: { now(): Date }, line?: OutboundLine | null): Promise<OutboundDecision> =>
  withOrg(app, organizationId, (q) => checkOutboundAllowed(q, to, now, line));

/** The trunk shape passed by the outbound gate contains its ID and current number. */
const lineOf = (id: string, e164: string | null): OutboundLine => ({ id, e164 });

const call = (organizationId: string, startedAt: string, options: { to?: string; from?: string | null; trunk?: string | null; direction?: string; status?: string } = {}): Promise<number> =>
  withSystem(app, (q) =>
    q.exec("insert into calls (organization_id, direction, channel, trunk_id, from_e164, to_e164, status, started_at) values ($1, $2, 'phone', $3, $4, $5, $6, $7)", [
      organizationId,
      options.direction ?? "outbound",
      options.trunk ?? null,
      options.from === undefined ? "+553133334444" : options.from,
      options.to ?? "+5531911110000",
      options.status ?? "completed",
      new Date(startedAt),
    ]),
  );

describe("checkOutboundAllowed", { timeout: 120_000 }, () => {
  it("permits when outbound policy is enabled and no other constraint blocks the call", async () => {
    const org = await organization("policy-ok");
    expect(await check(org, TO, at(NOON_SP.toISOString()))).toEqual({ allowed: true });
  });

  it("outbound_disabled with no policy or with the default disabled policy", async () => {
    expect(await check(await organization("policy-none", null), TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "outbound_disabled" });
    expect(await check(await organization("policy-off", { enabled: false }), TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "outbound_disabled" });
    const defaults = await createOrganization(app, "policy-defaults");
    await withSystem(app, (q) => q.exec("insert into outbound_policy (organization_id) values ($1)", [defaults]));
    expect(await check(defaults, TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "outbound_disabled" });
  });

  it("do_not_call normalizes the number to E.164 before matching", async () => {
    const org = await organization("policy-dnc");
    await withSystem(app, (q) => q.exec("insert into do_not_call (organization_id, e164, reason) values ($1, $2, 'pediu')", [org, TO]));
    for (const written of [TO, "(31) 99999-8888", "031999998888", "+55 31 99999 8888"]) {
      expect(await check(org, written, at(NOON_SP.toISOString())), written).toMatchObject({ allowed: false, code: "do_not_call" });
    }
    expect(await check(org, "+5531999997777", at(NOON_SP.toISOString()))).toEqual({ allowed: true });
    // Use only the organization's own do-not-call list.
    expect(await check(await organization("policy-dnc-other"), TO, at(NOON_SP.toISOString()))).toEqual({ allowed: true });
  });

  it("outside_window uses the policy's time zone rather than UTC or the host time zone", async () => {
    const org = await organization("policy-window"); // 09:00 às 20:00, America/Sao_Paulo
    // 11:59 UTC is 08:59 in São Paulo and outside the window, though it would be inside in UTC.
    expect(await check(org, TO, at("2030-05-10T11:59:00Z"))).toMatchObject({ allowed: false, code: "outside_window", message: expect.stringContaining("09:00 to 20:00 (America/Sao_Paulo)") });
    expect(await check(org, TO, at("2030-05-10T12:00:00Z"))).toEqual({ allowed: true });
    // 22:59 UTC is 19:59 in São Paulo and inside the window, though it would be outside in UTC.
    expect(await check(org, TO, at("2030-05-10T22:59:00Z"))).toEqual({ allowed: true });
    expect(await check(org, TO, at("2030-05-10T23:00:00Z"))).toMatchObject({ allowed: false, code: "outside_window" });

    // Same instant in another time zone: 12:00 UTC is 21:00 in Tokyo.
    const tokyo = await organization("policy-window-tokyo", { timezone: "Asia/Tokyo" });
    expect(await check(tokyo, TO, at("2030-05-10T12:00:00Z"))).toMatchObject({ allowed: false, code: "outside_window" });
    expect(await check(tokyo, TO, at("2030-05-10T00:00:00Z"))).toEqual({ allowed: true });
  });

  it("a window crossing midnight applies on both sides", async () => {
    const org = await organization("policy-overnight", { window_start: "22:00", window_end: "06:00" });
    expect(await check(org, TO, at("2030-05-11T02:00:00Z"))).toEqual({ allowed: true }); // 23:00 in São Paulo
    expect(await check(org, TO, at("2030-05-11T08:59:00Z"))).toEqual({ allowed: true }); // 05:59
    expect(await check(org, TO, at("2030-05-11T09:00:00Z"))).toMatchObject({ code: "outside_window" }); // 06:00
    expect(await check(org, TO, at(NOON_SP.toISOString()))).toMatchObject({ code: "outside_window" });
  });

  it("daily_cap_reached counts outbound calls for each line in the policy time zone", async () => {
    const org = await organization("policy-cap", { daily_cap_per_line: 2 });
    const lineId = await createTrunk(app, org, { callerId: "+553133334444" });
    const otherId = await createTrunk(app, org, { callerId: "+553144445555" });
    const line = lineOf(lineId, "+553133334444");
    const other = lineOf(otherId, "+553144445555");
    // Yesterday in São Paulo does not count (02:30 UTC on day 10 is still 23:30 on day 9 there).
    await call(org, "2030-05-10T02:30:00Z", { trunk: lineId });
    // Today in São Paulo starts at local midnight (03:00 UTC).
    await call(org, "2030-05-10T03:00:00Z", { trunk: lineId });
    // Exclude incoming calls, calls refused by policy, and calls from a different trunk.
    await call(org, "2030-05-10T13:00:00Z", { trunk: lineId, direction: "inbound" });
    await call(org, "2030-05-10T13:00:00Z", { trunk: lineId, status: "refused" });
    await call(org, "2030-05-10T13:00:00Z", { trunk: otherId, from: "+553144445555" });
    expect(await check(org, TO, at(NOON_SP.toISOString()), line)).toEqual({ allowed: true });

    await call(org, "2030-05-10T14:00:00Z", { trunk: lineId });
    expect(await check(org, TO, at(NOON_SP.toISOString()), line)).toMatchObject({ allowed: false, code: "daily_cap_reached" });
    // The other trunk has its own cap.
    expect(await check(org, TO, at(NOON_SP.toISOString()), other)).toEqual({ allowed: true });
    // Without a specified trunk, count across the organization: 3 calls today.
    expect(await check(org, TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "daily_cap_reached" });
    // The cap resets the following day.
    expect(await check(org, TO, at("2030-05-11T15:00:00Z"), line)).toEqual({ allowed: true });
  });

  it("daily_cap_reached follows the line and changing its number does not restore capacity", async () => {
    const org = await organization("policy-cap-renumber", { daily_cap_per_line: 2 });
    const line = await createTrunk(app, org, { callerId: "+553133334444" });
    // Two calls today from the old number.
    await call(org, "2030-05-10T13:00:00Z", { trunk: line, from: "+553133334444" });
    await call(org, "2030-05-10T14:00:00Z", { trunk: line, from: "+553133334444" });
    expect(await check(org, TO, at(NOON_SP.toISOString()), lineOf(line, "+553133334444"))).toMatchObject({ code: "daily_cap_reached" });
    // Changing the trunk number leaves the daily cap exhausted.
    await withSystem(app, (q) => q.exec("update trunks set caller_id_e164 = '+553155556666' where id = $1", [line]));
    expect(await check(org, TO, at(NOON_SP.toISOString()), lineOf(line, "+553155556666"))).toMatchObject({ code: "daily_cap_reached" });
  });

  it("daily_cap_reached carries the number's count when it moves to another line the same day", async () => {
    const org = await organization("policy-cap-number-moves", { daily_cap_per_line: 2 });
    const first = await createTrunk(app, org, { callerId: "+553133334444" });
    const second = await createTrunk(app, org, { callerId: "+553166667777" });
    await call(org, "2030-05-10T13:00:00Z", { trunk: first, from: "+553133334444" });
    await call(org, "2030-05-10T14:00:00Z", { trunk: first, from: "+553133334444" });
    expect(await check(org, TO, at(NOON_SP.toISOString()), lineOf(second, "+553166667777"))).toEqual({ allowed: true });
    // The first trunk releases the number and the second takes it. The number already exhausted today's
    // allowance.
    await withSystem(app, (q) => q.exec("update trunks set caller_id_e164 = '+553155556666' where id = $1", [first]));
    await withSystem(app, (q) => q.exec("update trunks set caller_id_e164 = '+553133334444' where id = $1", [second]));
    expect(await check(org, TO, at(NOON_SP.toISOString()), lineOf(second, "+553133334444"))).toMatchObject({ code: "daily_cap_reached" });
    // The first trunk keeps its existing count under its new number.
    expect(await check(org, TO, at(NOON_SP.toISOString()), lineOf(first, "+553155556666"))).toMatchObject({ code: "daily_cap_reached" });
  });

  it("daily_cap_reached still counts calls after deleting a line and recreating it with the same number", async () => {
    const org = await organization("policy-cap-recreate", { daily_cap_per_line: 2 });
    const gone = await createTrunk(app, org, { callerId: "+553133334444" });
    await call(org, "2030-05-10T13:00:00Z", { trunk: gone, from: "+553133334444" });
    await call(org, "2030-05-10T14:00:00Z", { trunk: gone, from: "+553133334444" });
    await withSystem(app, (q) => q.exec("delete from trunks where id = $1", [gone]));
    const orphans = await withSystem(app, (q) => q.many<{ trunk_id: string | null }>("select trunk_id from calls where organization_id = $1", [org]));
    expect(orphans.map((row) => row.trunk_id)).toEqual([null, null]);
    // A new trunk using the same number starts with today's cap exhausted.
    const fresh = await createTrunk(app, org, { callerId: "+553133334444" });
    expect(await check(org, TO, at(NOON_SP.toISOString()), lineOf(fresh, "+553133334444"))).toMatchObject({ code: "daily_cap_reached" });
    // A number that has not dialed today has the full allowance.
    const unused = await createTrunk(app, org, { callerId: "+553188889999" });
    expect(await check(org, TO, at(NOON_SP.toISOString()), lineOf(unused, "+553188889999"))).toEqual({ allowed: true });
  });

  it("daily_cap_reached through the single outbound gate uses the recorded line so changing the number mid-day does not reopen capacity", async () => {
    const org = await createOrganization(app, "cap-renumber-door");
    const agentId = await createAgent(app, org);
    const trunkId = await createTrunk(app, org, { callerId: "+553177770001" });
    await createPhoneNumber(app, org, trunkId, "+553177770001", agentId);
    await withSystem(app, (q) =>
      q.exec("insert into outbound_policy (organization_id, enabled, daily_cap_per_line, window_start, window_end, timezone) values ($1, true, 2, '00:00', '23:59', 'UTC')", [org]),
    );
    const ari = fakeAri();
    const clock = fakeClock();
    const deps = { db: app, ari, clock, calls: new AsteriskCalls({ ari, db: app, clock, log: () => undefined }), log: () => undefined };
    const dial = (to: string) => startOutboundCall(deps, { organizationId: org, agentId, toE164: to });

    expect(await dial("+5531911110001")).toMatchObject({ callId: expect.any(String) });
    // The trunk number changes as the panel permits, but the daily count stays with the trunk.
    await withSystem(app, (q) => q.exec("update trunks set caller_id_e164 = '+553177770002' where id = $1", [trunkId]));
    expect(await dial("+5531911110002")).toMatchObject({ callId: expect.any(String) });
    await withSystem(app, (q) => q.exec("update trunks set caller_id_e164 = '+553177770003' where id = $1", [trunkId]));
    expect(await dial("+5531911110003")).toMatchObject({ code: "daily_cap_reached" });
    expect(ari.originated).toHaveLength(2);
    const lines = await withSystem(app, (q) => q.many<{ trunk_id: string | null; from_e164: string | null; status: string }>("select trunk_id, from_e164, status from calls where organization_id = $1 order by started_at, id", [org]));
    expect(lines.map((row) => row.trunk_id)).toEqual([trunkId, trunkId, trunkId]);
    expect(lines.map((row) => row.status).sort()).toEqual(["refused", "ringing", "ringing"]);
  });

  it("attempts_exhausted counts outbound calls to the number across days", async () => {
    const org = await organization("policy-attempts", { max_attempts_per_contact: 2 });
    await call(org, "2030-05-01T15:00:00Z", { to: TO });
    await call(org, "2030-05-02T15:00:00Z", { to: TO, status: "refused" });
    await call(org, "2030-05-02T15:00:00Z", { to: TO, direction: "inbound" });
    expect(await check(org, TO, at(NOON_SP.toISOString()))).toEqual({ allowed: true });
    await call(org, "2030-05-03T15:00:00Z", { to: TO, status: "failed" });
    expect(await check(org, "(31) 99999-8888", at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "attempts_exhausted" });
    expect(await check(org, "+5531999997777", at(NOON_SP.toISOString()))).toEqual({ allowed: true });
  });

  it("each refusal includes code and message, in order: disabled, do-not-call, window, cap, attempts", async () => {
    const org = await organization("policy-order", { daily_cap_per_line: 0, max_attempts_per_contact: 0 });
    await withSystem(app, (q) => q.exec("insert into do_not_call (organization_id, e164) values ($1, $2)", [org, TO]));
    const night = at("2030-05-10T05:00:00Z");
    expect(await check(org, TO, night)).toMatchObject({ code: "do_not_call", message: expect.stringContaining(TO) });
    expect(await check(org, "+5531999997777", night)).toMatchObject({ code: "outside_window" });
    expect(await check(org, "+5531999997777", at(NOON_SP.toISOString()))).toMatchObject({ code: "daily_cap_reached" });
  });

  it("organization_suspended blocks outbound calls even if enabled in policy and allows other organizations to continue", async () => {
    const suspended = await organization("policy-suspended");
    const other = await organization("policy-suspended-other");
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = $2, suspended_reason = 'teste da fatia 4a' where id = $1", [suspended, NOON_SP]));
    expect(await check(suspended, TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "organization_suspended" });
    expect(await check(other, TO, at(NOON_SP.toISOString()))).toEqual({ allowed: true });
  });

  // Installation admin lock (section 3.4 of R8, slice 7b). Write directly through the database system role.
  // The panel tests cover the installation route that normally sets it.
  const lock = (organizationId: string, outboundAllowed: boolean) =>
    withSystem(app, (q) =>
      q.exec(
        "insert into organization_limits (organization_id, outbound_allowed) values ($1, $2) on conflict (organization_id) do update set outbound_allowed = excluded.outbound_allowed",
        [organizationId, outboundAllowed],
      ),
    );

  it("T1: outbound_allowed = true permits only if the organization's outbound policy is also enabled", async () => {
    const off = await organization("lock-true-off", { enabled: false });
    await lock(off, true);
    expect(await check(off, TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "outbound_disabled" });
    const none = await organization("lock-true-none", null);
    await lock(none, true);
    expect(await check(none, TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "outbound_disabled" });
    const on = await organization("lock-true-on");
    await lock(on, true);
    expect(await check(on, TO, at(NOON_SP.toISOString()))).toEqual({ allowed: true });
  });

  it("T2: outbound_allowed = false blocks ahead of an enabled policy without changing that policy", async () => {
    const org = await organization("lock-false");
    const other = await organization("lock-false-other");
    await lock(org, false);
    expect(await check(org, TO, at(NOON_SP.toISOString()))).toEqual({
      allowed: false,
      code: "outbound_not_allowed",
      message: "Outbound calls were turned off for this organization by the installation administration.",
    });
    // Check the lock before the do-not-call list and the call window. Return the lock's refusal.
    await withSystem(app, (q) => q.exec("insert into do_not_call (organization_id, e164) values ($1, $2)", [org, TO]));
    expect(await check(org, TO, at("2030-05-10T05:00:00Z"))).toMatchObject({ code: "outbound_not_allowed" });
    expect(await withSystem(app, (q) => q.one("select enabled from outbound_policy where organization_id = $1", [org]))).toEqual({ enabled: true });
    expect(await check(other, "+5531999997777", at(NOON_SP.toISOString()))).toEqual({ allowed: true });
    // Removing the lock restores the organization's selection.
    await lock(org, true);
    expect(await check(org, "+5531999997777", at(NOON_SP.toISOString()))).toEqual({ allowed: true });
  });

  it("T2: the single outbound gate records a refused call with the reason and originates no channel", async () => {
    const line = async (label: string, number: string) => {
      const organizationId = await createOrganization(app, label);
      const agentId = await createAgent(app, organizationId);
      const trunkId = await createTrunk(app, organizationId, { callerId: number });
      await createPhoneNumber(app, organizationId, trunkId, number, agentId);
      await withSystem(app, (q) =>
        q.exec("insert into outbound_policy (organization_id, enabled, window_start, window_end, timezone) values ($1, true, '00:00', '23:59', 'UTC')", [organizationId]),
      );
      return { organizationId, agentId };
    };
    const locked = await line("lock-outbound", "+553177776666");
    const free = await line("lock-outbound-other", "+553177775555");
    await lock(locked.organizationId, false);
    const ari = fakeAri();
    const clock = fakeClock();
    const deps = { db: app, ari, clock, calls: new AsteriskCalls({ ari, db: app, clock, log: () => undefined }), log: () => undefined };

    const refused = await startOutboundCall(deps, { organizationId: locked.organizationId, agentId: locked.agentId, toE164: "+5531911112222" });
    expect(refused).toMatchObject({ code: "outbound_not_allowed" });
    const calls = await callsOf(app, locked.organizationId);
    expect(calls).toMatchObject([{ direction: "outbound", status: "refused", end_reason: "outbound_not_allowed" }]);
    expect(await eventsOf(app, calls[0]?.id ?? "")).toEqual([{ kind: "call_refused", payload: { reason: "outbound_not_allowed", message: expect.any(String), to: "+5531911112222" } }]);
    expect(ari.originated).toEqual([]);

    expect(await startOutboundCall(deps, { organizationId: free.organizationId, agentId: free.agentId, toE164: "+5531911112222" })).toMatchObject({ callId: expect.any(String) });
    expect(ari.originated).toHaveLength(1);
  });

  it("T3: suspension takes precedence over an installation lock", async () => {
    const org = await organization("lock-suspended");
    await lock(org, false);
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = $2, suspended_reason = 'teste da fatia 7b' where id = $1", [org, NOON_SP]));
    expect(await check(org, TO, at(NOON_SP.toISOString()))).toMatchObject({ allowed: false, code: "organization_suspended" });
  });
});
