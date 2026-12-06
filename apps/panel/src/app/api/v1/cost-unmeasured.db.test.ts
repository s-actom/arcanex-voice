// Unmeasured cost on the panel (R4, slice 4b, brain catalog design 3.5 and 3.6). An entry with
// `cost_measured = false` stores zero but does not indicate free usage. Each sum in `/costs` (overall,
// daily, agents, engines) and the call total count these entries (`unmeasuredCount`) with the same day and
// agent attribution as the sum.
import { afterAll, describe, expect, it } from "vitest";
import { NOW, call, createOrganization, createUser, insert, startPanel } from "../../../../test/kit";
import { POST as createAgent } from "./agents/route";
import { GET as getCall } from "./calls/[id]/route";
import { GET as costs } from "./system/costs/route";

const panel = startPanel();
afterAll(() => panel.close());

const CENT = 1_000_000; // micro-centavos
const at = (seconds: number): Date => new Date(NOW.getTime() - 3_600_000 + seconds * 1000);
const TODAY = NOW.toISOString().slice(0, 10);

async function team(label: string) {
  const organizationId = await createOrganization(panel.app, label);
  const cookie = (await createUser(panel.app, organizationId, "owner")).cookie;
  const newAgent = async (name: string): Promise<string> =>
    ((await call(createAgent, { method: "POST", cookie, body: { name, engine: "simulated" } })).data as { id: string }).id;
  const agentId = await newAgent(`Agente ${label}`);
  const newCall = (): Promise<string> =>
    insert(
      panel.app,
      organizationId,
      "insert into calls (organization_id, agent_id, direction, channel, status, started_at, answered_at, ended_at, engine, cost_cents) values ($1, $2, 'inbound', 'phone', 'completed', $3, $3, $4, 'simulated', 0) returning id",
      [organizationId, agentId, at(0), at(60)],
    );
  const line = (
    callId: string,
    engine: string,
    microcents: number,
    measured: boolean,
    options: { model?: string; when?: Date; agentId?: string } = {},
  ): Promise<string> =>
    insert(
      panel.app,
      organizationId,
      "insert into usage_ledger (organization_id, call_id, agent_id, engine, model, seconds, cost_cents, cost_microcents, cost_measured, at) values ($1, $2, $3, $4, $5, 0, round($6::numeric / 1000000)::int, $6, $7, $8) returning id",
      [organizationId, callId, options.agentId ?? null, engine, options.model ?? null, microcents, measured, options.when ?? at(90)],
    );
  return { organizationId, cookie, agentId, newAgent, newCall, line };
}

interface Costs {
  totalCents: number;
  unmeasuredCount: number;
  byDay: Array<{ day: string; costCents: number; unmeasuredCount: number }>;
  byAgent: Array<{ agentId: string | null; costCents: number; unmeasuredCount: number }>;
  byEngine: Array<{ engine: string; costCents: number; unmeasuredCount: number }>;
}

describe("Unmeasured cost in the panel", () => {
  it("Without unmeasured lines, each total reports zero such lines and upgrades show no difference", async () => {
    const { cookie, agentId, newCall, line } = await team("custo todo medido");
    const callId = await newCall();
    await line(callId, "simulated", 12 * CENT, true);

    const read = (await call(costs, { cookie })).data as Costs;
    expect(read.totalCents).toBe(12);
    expect(read.unmeasuredCount).toBe(0);
    expect(read.byDay).toEqual([expect.objectContaining({ day: TODAY, costCents: 12, unmeasuredCount: 0 })]);
    expect(read.byAgent).toEqual([expect.objectContaining({ agentId, costCents: 12, unmeasuredCount: 0 })]);
    expect(read.byEngine).toEqual([expect.objectContaining({ engine: "simulated", costCents: 12, unmeasuredCount: 0 })]);
    expect((await call(getCall, { cookie, params: { id: callId } })).data).toMatchObject({ costCents: 0, unmeasuredCount: 0 });
  });

  it("With one measured and one unmeasured line, reports the measured sum and unmeasured count in each total and on the call", async () => {
    const { cookie, agentId, newCall, line } = await team("custo nao medido");
    // Measured voice and two reads by an unpriced model on the same call.
    const lida = await newCall();
    await line(lida, "simulated", 12 * CENT, true);
    await line(lida, "brain:openai", 0, false, { model: "modelo-sem-preco" });
    await line(lida, "brain:openai", 0, false, { model: "modelo-sem-preco" });
    // A second call with all costs measured.
    const medida = await newCall();
    await line(medida, "simulated", 3 * CENT, true);

    const read = (await call(costs, { cookie })).data as Costs;
    // The total remains the same. Count unmeasured entries separately from measured zero-cost usage.
    expect(read.totalCents).toBe(15);
    expect(read.unmeasuredCount).toBe(2);
    expect(read.byDay).toEqual([expect.objectContaining({ day: TODAY, costCents: 15, unmeasuredCount: 2 })]);
    expect(read.byAgent).toEqual([expect.objectContaining({ agentId, costCents: 15, unmeasuredCount: 2 })]);
    expect(read.byEngine).toContainEqual(expect.objectContaining({ engine: "brain:openai", costCents: 0, unmeasuredCount: 2 }));
    expect(read.byEngine).toContainEqual(expect.objectContaining({ engine: "simulated", costCents: 15, unmeasuredCount: 0 }));

    expect((await call(getCall, { cookie, params: { id: lida } })).data).toMatchObject({ unmeasuredCount: 2 });
    expect((await call(getCall, { cookie, params: { id: medida } })).data).toMatchObject({ unmeasuredCount: 0 });
  });

  it("Dates the unmeasured line in the organization's time zone, as in the total", async () => {
    const { cookie, newCall, line } = await team("custo nao medido meia-noite");
    // 02:00 UTC on day 1 is 23:00 on the previous day in São Paulo, the default time zone.
    const callId = await newCall();
    await line(callId, "brain:openai", 0, false, { model: "modelo-sem-preco", when: new Date("2026-03-01T02:00:00.000Z") });
    await line(callId, "simulated", 4 * CENT, true, { when: new Date("2026-03-01T12:00:00.000Z") });

    const read = (await call(costs, { cookie, query: "?from=2026-02-28&to=2026-03-01" })).data as Costs;
    expect(read.byDay).toEqual([
      expect.objectContaining({ day: "2026-02-28", costCents: 0, unmeasuredCount: 1 }),
      expect.objectContaining({ day: "2026-03-01", costCents: 4, unmeasuredCount: 0 }),
    ]);
  });

  it("Counts unmeasured lines across all days in the total", async () => {
    const { cookie, newCall, line } = await team("custo nao medido dois dias");
    const callId = await newCall();
    await line(callId, "simulated", 4 * CENT, true, { when: new Date("2026-02-28T12:00:00.000Z") });
    await line(callId, "brain:openai", 0, false, { model: "modelo-sem-preco", when: new Date("2026-02-28T13:00:00.000Z") });
    await line(callId, "brain:openai", 0, false, { model: "modelo-sem-preco", when: new Date("2026-03-01T12:00:00.000Z") });
    await line(callId, "brain:openai", 0, false, { model: "modelo-sem-preco", when: new Date("2026-03-01T13:00:00.000Z") });

    const read = (await call(costs, { cookie, query: "?from=2026-02-28&to=2026-03-01" })).data as Costs;
    expect(read.byDay).toEqual([
      expect.objectContaining({ day: "2026-02-28", unmeasuredCount: 1 }),
      expect.objectContaining({ day: "2026-03-01", unmeasuredCount: 2 }),
    ]);
    expect(read.unmeasuredCount).toBe(3);
  });

  it("For a handoff, attributes the unmeasured line to the agent in its segment", async () => {
    const { cookie, agentId, newAgent, newCall, line } = await team("custo nao medido passagem");
    const destino = await newAgent("Agente de destino");
    const callId = await newCall();
    await line(callId, "simulated", 5 * CENT, true, { agentId });
    await line(callId, "brain:openai", 0, false, { model: "modelo-sem-preco", agentId: destino });

    const read = (await call(costs, { cookie })).data as Costs;
    expect(read.byAgent).toContainEqual(expect.objectContaining({ agentId, costCents: 5, unmeasuredCount: 0 }));
    expect(read.byAgent).toContainEqual(expect.objectContaining({ agentId: destino, costCents: 0, unmeasuredCount: 1 }));
  });

  it("An unmeasured line outside the period is excluded", async () => {
    const { cookie, newCall, line } = await team("custo nao medido fora do periodo");
    await line(await newCall(), "brain:openai", 0, false, { model: "modelo-sem-preco" });
    const read = (await call(costs, { cookie, query: "?from=2020-01-01&to=2020-01-31" })).data as Costs;
    expect(read.unmeasuredCount).toBe(0);
  });

  it("Unmeasured lines from another organization are hidden", async () => {
    const a = await team("custo nao medido org a");
    const b = await team("custo nao medido org b");
    await a.line(await a.newCall(), "brain:openai", 0, false, { model: "modelo-sem-preco" });
    await b.line(await b.newCall(), "simulated", 5 * CENT, true);
    const read = (await call(costs, { cookie: b.cookie })).data as Costs;
    expect(read.unmeasuredCount).toBe(0);
    expect(read.byEngine.every((row) => row.unmeasuredCount === 0)).toBe(true);
  });
});
