import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrganization, openTestDbs } from "../test/helpers";
import { createAccount } from "./accounts";
import { costTotal, organizationDays } from "./costs";
import { monthCost, organizationLimits, setOrganizationLimits, spendCapReached } from "./limits";
import type { OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

// R8 design section 3.4, slice 7c: monthly spending cap per organization.
const { app, owner } = openTestDbs();
// At noon on March 15 in São Paulo, the organization’s current month is March.
const NOW = new Date("2026-03-15T15:00:00.000Z");

let actor: string;
beforeAll(async () => {
  actor = (await withSystem(app, (q) => createAccount(q, { email: `spend-cap-${randomUUID()}@example.test`, passwordHash: "x" }))) ?? "";
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

/** An organization with a call to attach usage rows to. */
async function organization(timezone?: string): Promise<{ id: string; callId: string }> {
  const id = await createOrganization(app, `spend-cap-${randomUUID()}`);
  if (timezone) await withSystem(app, (q) => q.exec("insert into outbound_policy (organization_id, timezone) values ($1, $2)", [id, timezone]));
  const callId = await withOrg(app, id, async (q) => {
    const call = await q.one<{ id: string }>("insert into calls (organization_id, direction, channel, status, started_at) values ($1, 'inbound', 'simulated', 'completed', $2) returning id", [id, NOW]);
    return call?.id ?? "";
  });
  return { id, callId };
}

async function spend(org: { id: string; callId: string }, microcents: number, at: Date, extra: { estimated?: boolean; measured?: boolean } = {}): Promise<void> {
  await withOrg(app, org.id, (q) =>
    q.exec(
      "insert into usage_ledger (organization_id, call_id, engine, cost_cents, cost_microcents, cost_estimated, cost_measured, at) values ($1, $2, 'simulated', round($3::numeric / 1000000)::int, $3, $4, $5, $6)",
      [org.id, org.callId, microcents, extra.estimated ?? false, extra.measured ?? true, at],
    ),
  );
}

const cap = (org: { id: string }, cents: number | null) => setOrganizationLimits(app, org.id, { monthlySpendCapCents: cents }, actor, NOW);
const check = (org: { id: string }) => withOrg(app, org.id, (q) => spendCapReached(q, NOW));

/** Um `OrgQuery` que conta as consultas e reprova qualquer leitura do extrato. */
function watched(q: OrgQuery): { q: OrgQuery; sql: string[] } {
  const sql: string[] = [];
  const guard = (text: string): void => {
    sql.push(text);
    if (/usage_ledger/.test(text)) throw new Error("read usage_ledger");
  };
  return {
    sql,
    q: {
      organizationId: q.organizationId,
      one: (text, params) => (guard(text), q.one(text, params)),
      many: (text, params) => (guard(text), q.many(text, params)),
      exec: (text, params) => (guard(text), q.exec(text, params)),
    } as OrgQuery,
  };
}

describe("spendCapReached", () => {
  it("T1: skips summing and allows the call when there is no limits row or the cap is null", async () => {
    const org = await organization();
    await spend(org, 10_000_000_000, NOW);
    await withOrg(app, org.id, async (q) => {
      const spy = watched(q);
      expect(await spendCapReached(spy.q, NOW)).toEqual({ reached: false });
      expect(spy.sql).toHaveLength(1);
    });
    // A limits row exists, but its cap is null and another column is set.
    await setOrganizationLimits(app, org.id, { maxAgents: 3 }, actor, NOW);
    await withOrg(app, org.id, async (q) => {
      const spy = watched(q);
      expect(await spendCapReached(spy.q, NOW)).toEqual({ reached: false });
      expect(spy.sql).toHaveLength(1);
    });
  });

  it("T2: rejects at the exact converted cap without rounding the sum, and accepts one microcent below it", async () => {
    const org = await organization();
    await cap(org, 500);
    // 499,999,999 + 1 microcents totals 500,000,000. Rounded per-row cost_cents would be 500 + 0.
    await spend(org, 499_999_999, NOW);
    expect(await check(org)).toEqual({ reached: false });
    await spend(org, 1, NOW);
    expect(await check(org)).toEqual({ reached: true, capCents: 500, spentMicrocents: 500_000_000 });
  });

  it("T2: rounded `cost_cents` is too coarse, since 3 rows at 0.4 cents add up to 1.2 cents instead of 0", async () => {
    const org = await organization();
    await cap(org, 1);
    for (let i = 0; i < 3; i += 1) await spend(org, 400_000, NOW);
    expect(await check(org)).toEqual({ reached: true, capCents: 1, spentMicrocents: 1_200_000 });
  });

  it("a cap of 0 blocks all calls even when there has been no spending", async () => {
    const org = await organization();
    await cap(org, 0);
    expect(await check(org)).toEqual({ reached: true, capCents: 0, spentMicrocents: 0 });
  });

  it("T3: excludes spend at 23:30 on the last day of the previous month in the organization's time zone, even when UTC is already in the next month", async () => {
    const org = await organization("America/Sao_Paulo");
    await cap(org, 100);
    // February 28 at 23:30 in São Paulo is March 1 at 02:30 UTC.
    await spend(org, 100_000_000, new Date("2026-03-01T02:30:00.000Z"));
    expect(await check(org)).toEqual({ reached: false });
    // March 1 at 00:30 in São Paulo counts toward March.
    await spend(org, 100_000_000, new Date("2026-03-01T03:30:00.000Z"));
    expect(await check(org)).toEqual({ reached: true, capCents: 100, spentMicrocents: 100_000_000 });
  });

  it("T3: uses the organization's time zone, so the same instant in Tokyo already falls in March", async () => {
    const org = await organization("Asia/Tokyo");
    await cap(org, 100);
    // February 28 at 15:30 UTC is March 1 at 00:30 in Tokyo.
    await spend(org, 100_000_000, new Date("2026-02-28T15:30:00.000Z"));
    expect(await check(org)).toEqual({ reached: true, capCents: 100, spentMicrocents: 100_000_000 });
  });

  it("T3: interprets `now` in the organization's time zone at month rollover, so 01:00 UTC on 1 April is still 31 March in São Paulo and March spend counts", async () => {
    // Verifier 2 probe P5 (DESA-213) fails if `monthCost` defines the month’s days in UTC.
    const org = await organization("America/Sao_Paulo");
    await cap(org, 5);
    await spend(org, 5_000_000, new Date("2026-03-20T12:00:00.000Z"));
    expect(await withOrg(app, org.id, (q) => spendCapReached(q, new Date("2026-04-01T01:00:00.000Z")))).toEqual({ reached: true, capCents: 5, spentMicrocents: 5_000_000 });
  });

  it("reuses the limits already read by the gate and skips `organization_limits` and all other queries when there is no cap", async () => {
    const org = await organization();
    await spend(org, 10_000_000_000, NOW);
    await setOrganizationLimits(app, org.id, { maxAgents: 3 }, actor, NOW);
    await withOrg(app, org.id, async (q) => {
      const limits = await organizationLimits(q);
      const spy = watched(q);
      expect(await spendCapReached(spy.q, NOW, limits)).toEqual({ reached: false });
      expect(spy.sql).toEqual([]);
    });
    // When a cap is supplied, use the provided limits and read only the monthly sum.
    await cap(org, 1);
    await withOrg(app, org.id, async (q) => {
      const limits = await organizationLimits(q);
      const sql: string[] = [];
      const counted = { organizationId: q.organizationId, one: (t: string, p?: unknown[]) => (sql.push(t), q.one(t, p)), many: (t: string, p?: unknown[]) => (sql.push(t), q.many(t, p)), exec: (t: string, p?: unknown[]) => (sql.push(t), q.exec(t, p)) } as OrgQuery;
      expect(await spendCapReached(counted, NOW, limits)).toMatchObject({ reached: true, capCents: 1 });
      expect(sql.filter((text) => /organization_limits/.test(text))).toEqual([]);
    });
  });

  it("T4: organization B's spending does not count toward organization A's cap", async () => {
    const a = await organization();
    const b = await organization();
    await cap(a, 100);
    await spend(b, 900_000_000, NOW);
    expect(await check(a)).toEqual({ reached: false });
    await spend(a, 99_999_999, NOW);
    expect(await check(a)).toEqual({ reached: false });
  });

  it("T6: matches the monthly Costs view total for data that includes estimated costs and an unmeasured row", async () => {
    const org = await organization();
    await spend(org, 123_456_789, NOW, { estimated: true });
    await spend(org, 0, NOW, { measured: false });
    await spend(org, 1_000_001, new Date("2026-03-02T12:00:00.000Z"));
    await spend(org, 7_000_000, new Date("2026-02-20T12:00:00.000Z"));
    const { screen, month } = await withOrg(app, org.id, async (q) => {
      const days = await organizationDays(q, NOW);
      return { screen: await costTotal(q, { from: days.monthStart, to: days.today }), month: await monthCost(q, NOW) };
    });
    expect(month).toEqual({ from: "2026-03-01", to: "2026-03-15", ...screen });
    expect(screen).toEqual({ microcents: 124_456_790, unmeasuredCount: 1, estimatedCount: 1 });
    await cap(org, 124);
    expect(await check(org)).toEqual({ reached: true, capCents: 124, spentMicrocents: screen.microcents });
    await cap(org, 125);
    expect(await check(org)).toEqual({ reached: false });
  });
});

describe("setOrganizationLimits with a monthly cap", () => {
  it("saves the cap, audits the old and new values, removes it with null, and rejects values other than integers of 0 or greater", async () => {
    const org = await organization();
    expect(await cap(org, 5000)).toEqual({ ok: true, limits: { monthlySpendCapCents: 5000, maxTrunks: null, maxAgents: null, outboundAllowed: true } });
    await cap(org, 5000);
    await cap(org, null);
    const events = await owner.pool.query("select payload from installation_events where kind = 'organization_limits_changed' and organization_id = $1 order by id", [org.id]);
    expect(events.rows.map((row) => row.payload)).toEqual([
      { before: { monthly_spend_cap_cents: null }, after: { monthly_spend_cap_cents: 5000 } },
      { before: { monthly_spend_cap_cents: 5000 }, after: { monthly_spend_cap_cents: null } },
    ]);
    for (const value of [-1, 1.5, "10", Number.NaN]) {
      await expect(setOrganizationLimits(app, org.id, { monthlySpendCapCents: value as number }, actor, NOW)).rejects.toThrow(/non-negative integer/);
    }
  });

  it("the organization can read the cap but cannot write it", async () => {
    const org = await organization();
    await cap(org, 100);
    await expect(withOrg(app, org.id, (q) => q.exec("update organization_limits set monthly_spend_cap_cents = null where organization_id = $1", [org.id]))).rejects.toThrow(/permission denied/);
  });
});
