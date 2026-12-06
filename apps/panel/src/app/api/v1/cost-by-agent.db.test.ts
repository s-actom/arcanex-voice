// Cost per agent in the panel (slice 4c of 13/11, sections 4.3 and 7, record 0020). In Costs and call
// detail, assign each ledger entry to its segment's agent and calculate engine minutes from segments. The
// total stays the same.
import { recordEvent, withOrg } from "@deskvoice/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOW, call, createOrganization, createUser, insert, startPanel } from "../../../../test/kit";
import { DELETE as deleteAgent } from "./agents/[id]/route";
import { POST as createAgent } from "./agents/route";
import { GET as getCall } from "./calls/[id]/route";
import { GET as costs } from "./system/costs/route";

const panel = startPanel();
afterAll(() => panel.close());

const at = (seconds: number): Date => new Date(NOW.getTime() - 3_600_000 + seconds * 1000);
const CENT = 1_000_000; // micro-centavos

interface Costs {
  totalCents: number;
  byDay: Array<{ day: string; costCents: number; billedSeconds: number }>;
  byAgent: Array<{ agentId: string | null; name: string | null; costCents: number; calls: number }>;
  byEngine: Array<{ engine: string; costCents: number; callSeconds: number }>;
}
interface CostByAgent {
  costCents: number;
  costByAgent: Array<{ agentId: string | null; name: string | null; costCents: number; unmeasuredCount: number; estimatedCount: number }>;
}

async function team(label: string) {
  const organizationId = await createOrganization(panel.app, label);
  const cookie = (await createUser(panel.app, organizationId, "owner")).cookie;
  const agent = async (name: string): Promise<string> => {
    const created = await call(createAgent, { method: "POST", cookie, body: { name, engine: "simulated" } });
    expect(created.status).toBe(200);
    return (created.data as { id: string }).id;
  };
  /** A call answered by `agentId` with `engine` from second `from` to `to`, measured from one hour before NOW. */
  const newCall = (agentId: string | null, engine: string, from: number, to: number): Promise<string> =>
    insert(
      panel.app,
      organizationId,
      "insert into calls (organization_id, agent_id, direction, channel, status, started_at, answered_at, ended_at, engine, cost_cents) values ($1, $2, 'inbound', 'phone', 'completed', $3, $3, $4, $5, 0) returning id",
      [organizationId, agentId, at(from), at(to), engine],
    );
  const line = (callId: string, agentId: string | null, engine: string, microcents: number, second: number): Promise<string> =>
    insert(
      panel.app,
      organizationId,
      "insert into usage_ledger (organization_id, call_id, agent_id, engine, seconds, cost_cents, cost_microcents, at) values ($1, $2, $3, $4, 0, round($5::numeric / 1000000)::int, $5, $6) returning id",
      [organizationId, callId, agentId, engine, microcents, at(second)],
    );
  const handoff = (callId: string, from: string, to: string, second: number, engine?: string): Promise<void> =>
    withOrg(panel.app, organizationId, (q) =>
      recordEvent(q, callId, "agent_handoff", { from: { id: from, name: "x" }, to: { id: to, name: "y" }, ...(engine && { engine }), reason: "r", summary: "s" }, at(second)),
    );
  const readCosts = async (): Promise<Costs> => (await call(costs, { cookie })).data as Costs;
  const readCall = async (id: string): Promise<CostByAgent> => (await call(getCall, { cookie, params: { id } })).data as CostByAgent;
  return { organizationId, cookie, agent, newCall, line, handoff, readCosts, readCall };
}

// Pre-4c Costs queries from `route.ts` of `520cb81`. The new page must match them for calls without
// handoffs.
const ZONE = "cross join (select coalesce((select timezone from outbound_policy), 'America/Sao_Paulo') as zone) z";
const BEFORE_BY_AGENT = `select c.agent_id as "agentId", a.name, coalesce(sum(l.cost_microcents), 0)::text as microcents, count(distinct l.call_id)::int as calls
   from usage_ledger l join calls c on c.id = l.call_id left join agents a on a.id = c.agent_id ${ZONE}
  where (l.at at time zone z.zone)::date between $1::date and $2::date group by 1, 2 order by 3 desc`;
const BEFORE_BY_ENGINE = `with scoped as (select l.engine, l.call_id, l.cost_microcents from usage_ledger l ${ZONE} where (l.at at time zone z.zone)::date between $1::date and $2::date),
      answered as (
        select c.engine, coalesce(sum(extract(epoch from (c.ended_at - c.answered_at))), 0)::int as seconds
          from calls c ${ZONE}
         where c.answered_at is not null and c.ended_at is not null and (c.ended_at at time zone z.zone)::date between $1::date and $2::date
         group by 1)
 select s.engine, coalesce(sum(s.cost_microcents), 0)::text as microcents, coalesce(a.seconds, 0)::int as seconds
   from scoped s left join answered a on a.engine = s.engine group by s.engine, a.seconds order by coalesce(sum(s.cost_microcents), 0) desc`;

async function before(organizationId: string, period: { from: string; to: string }) {
  return withOrg(panel.app, organizationId, async (q) => ({
    byAgent: (await q.many<{ agentId: string | null; name: string | null; microcents: string; calls: number }>(BEFORE_BY_AGENT, [period.from, period.to])).map((row) => ({
      agentId: row.agentId,
      name: row.name,
      costCents: Math.round(Number(row.microcents) / CENT),
      calls: row.calls,
    })),
    byEngine: (await q.many<{ engine: string; microcents: string; seconds: number }>(BEFORE_BY_ENGINE, [period.from, period.to])).map((row) => ({
      engine: row.engine,
      costCents: Math.round(Number(row.microcents) / CENT),
      callSeconds: row.seconds,
    })),
  }));
}
const shape = (costsRead: Costs) => ({
  byAgent: costsRead.byAgent.map(({ agentId, name, costCents, calls }) => ({ agentId, name, costCents, calls })),
  byEngine: costsRead.byEngine.map(({ engine, costCents, callSeconds }) => ({ engine, costCents, callSeconds })),
});

describe("Costs with agent handoffs", () => {
  it("A answers and hands off to B. Each segment costs 10 c, each agent gets 10 c, the total stays 20 c, and minutes come from the segments", async () => {
    const { agent, newCall, line, handoff, readCosts, readCall } = await team("cost-by-agent-basic");
    const recepcao = await agent("Recepção");
    const agenda = await agent("Agenda");
    // 300-second call: 120 seconds from Reception on OpenAI and 180 seconds from Scheduling on Gemini.
    const callId = await newCall(recepcao, "openai-realtime", 0, 300);
    await handoff(callId, recepcao, agenda, 120, "gemini-live");
    await line(callId, recepcao, "openai-realtime", 10 * CENT, 110);
    await line(callId, agenda, "gemini-live", 10 * CENT, 290);

    const read = await readCosts();
    expect(read.totalCents).toBe(20);
    expect(read.byAgent).toEqual(
      expect.arrayContaining([
        { agentId: recepcao, name: "Recepção", costCents: 10, calls: 1, unmeasuredCount: 0, estimatedCount: 0 },
        { agentId: agenda, name: "Agenda", costCents: 10, calls: 1, unmeasuredCount: 0, estimatedCount: 0 },
      ]),
    );
    expect(read.byAgent).toHaveLength(2);
    expect(shape(read).byEngine).toEqual(
      expect.arrayContaining([
        { engine: "openai-realtime", costCents: 10, callSeconds: 120 },
        { engine: "gemini-live", costCents: 10, callSeconds: 180 },
      ]),
    );
    // Call detail shows each agent's cost in spend order.
    expect((await readCall(callId)).costByAgent).toEqual([
      { agentId: recepcao, name: "Recepção", costCents: 10, unmeasuredCount: 0, estimatedCount: 0 },
      { agentId: agenda, name: "Agenda", costCents: 10, unmeasuredCount: 0, estimatedCount: 0 },
    ]);
  });

  it("With three segments including a return to the first engine, each engine totals its own segments and post-call classification stays with the answering agent", async () => {
    const { agent, newCall, line, handoff, readCosts, readCall } = await team("cost-by-agent-three");
    const recepcao = await agent("Recepção");
    const agenda = await agent("Agenda");
    const financeiro = await agent("Financeiro");
    const callId = await newCall(recepcao, "openai-realtime", 0, 400);
    await handoff(callId, recepcao, agenda, 100, "gemini-live");
    await handoff(callId, agenda, financeiro, 250, "openai-realtime");
    await line(callId, recepcao, "openai-realtime", 3 * CENT, 90);
    await line(callId, agenda, "gemini-live", 4 * CENT, 240);
    await line(callId, financeiro, "openai-realtime", 5 * CENT, 390);
    // Post-call classification has no segment, so `agent_id` is null and the entry belongs to the answering
    // agent.
    await line(callId, null, "openai-realtime", 34_000, 500);

    const read = await readCosts();
    expect(read.totalCents).toBe(12);
    expect(read.byAgent).toEqual(
      expect.arrayContaining([
        { agentId: recepcao, name: "Recepção", costCents: 3, calls: 1, unmeasuredCount: 0, estimatedCount: 0 },
        { agentId: agenda, name: "Agenda", costCents: 4, calls: 1, unmeasuredCount: 0, estimatedCount: 0 },
        { agentId: financeiro, name: "Financeiro", costCents: 5, calls: 1, unmeasuredCount: 0, estimatedCount: 0 },
      ]),
    );
    // OpenAI has 100 and 150 seconds. Gemini has 150 seconds. Their sum is the call duration.
    expect(shape(read).byEngine).toEqual(
      expect.arrayContaining([
        { engine: "openai-realtime", costCents: 8, callSeconds: 250 },
        { engine: "gemini-live", costCents: 4, callSeconds: 150 },
      ]),
    );
    expect((await readCall(callId)).costByAgent.map((row) => [row.name, row.costCents])).toEqual([
      ["Recepção", 3],
      ["Agenda", 4],
      ["Financeiro", 5],
    ]);
  });

  it("A call without handoff matches the previous panel totals, including the legacy line with a null agent_id", async () => {
    const { organizationId, agent, newCall, line, readCosts, readCall } = await team("cost-by-agent-same");
    const recepcao = await agent("Recepção");
    const vendas = await agent("Vendas");
    const first = await newCall(recepcao, "openai-realtime", 0, 159);
    const second = await newCall(vendas, "gemini-live", 200, 261);
    const third = await newCall(recepcao, "gemini-live", 300, 330);
    // Pre-4a entries have null `agent_id` and belong to the answering agent.
    await line(first, null, "openai-realtime", 12 * CENT, 100);
    await line(first, null, "openai-realtime", 34_000, 160);
    await line(second, vendas, "gemini-live", 7 * CENT + 600_000, 250);
    await line(third, recepcao, "gemini-live", 2 * CENT, 320);

    const read = await readCosts();
    const old = await before(organizationId, { from: "2026-01-31", to: "2026-03-01" });
    expect(shape(read)).toEqual(old);
    expect(read.totalCents).toBe(22);
    expect(read.byAgent).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: recepcao, costCents: 14, calls: 2 })]));
    // With one agent, the cost list contains one item and the call detail still hides it.
    expect((await readCall(first)).costByAgent).toEqual([{ agentId: recepcao, name: "Recepção", costCents: 12, unmeasuredCount: 0, estimatedCount: 0 }]);
  });

  it("Legacy handoffs from before 4c without an engine on the event keep the whole call on the answering engine", async () => {
    const { organizationId, agent, newCall, line, handoff, readCosts } = await team("cost-by-agent-untold");
    const recepcao = await agent("Recepção");
    const agenda = await agent("Agenda");
    const callId = await newCall(recepcao, "openai-realtime", 0, 300);
    await handoff(callId, recepcao, agenda, 120);
    await line(callId, recepcao, "openai-realtime", 10 * CENT, 110);
    await line(callId, agenda, "gemini-live", 10 * CENT, 290);

    const read = await readCosts();
    expect(read.byEngine.map(({ engine, callSeconds }) => ({ engine, callSeconds }))).toEqual(
      expect.arrayContaining([
        { engine: "openai-realtime", callSeconds: 300 },
        { engine: "gemini-live", callSeconds: 0 },
      ]),
    );
    expect(shape(read).byEngine).toEqual((await before(organizationId, { from: "2026-01-31", to: "2026-03-01" })).byEngine);
    expect(read.totalCents).toBe(20);
  });
});

describe("o agente apagado", () => {
  it("Deleting the destination assigns its segment to the answering agent. Deleting the answering agent moves it to Deleted agent. The total stays the same", async () => {
    const { cookie, agent, newCall, line, handoff, readCosts, readCall } = await team("cost-by-agent-deleted");
    const recepcao = await agent("Recepção");
    const agenda = await agent("Agenda");
    const callId = await newCall(recepcao, "openai-realtime", 0, 300);
    await handoff(callId, recepcao, agenda, 120, "gemini-live");
    await line(callId, recepcao, "openai-realtime", 10 * CENT, 110);
    await line(callId, agenda, "gemini-live", 10 * CENT, 290);

    // Deleting the handoff recipient lets `on delete set null` clear the entry's `agent_id`, returning its
    // cost to the answering agent.
    expect((await call(deleteAgent, { method: "DELETE", cookie, params: { id: agenda } })).status).toBe(200);
    let read = await readCosts();
    expect(read.totalCents).toBe(20);
    expect(read.byAgent).toEqual([{ agentId: recepcao, name: "Recepção", costCents: 20, calls: 1, unmeasuredCount: 0, estimatedCount: 0 }]);
    expect((await readCall(callId)).costByAgent).toEqual([{ agentId: recepcao, name: "Recepção", costCents: 20, unmeasuredCount: 0, estimatedCount: 0 }]);
    // Engine minutes remain unchanged because they do not depend on the agent.
    expect(read.byEngine.map(({ engine, callSeconds }) => [engine, callSeconds])).toEqual(expect.arrayContaining([["openai-realtime", 120], ["gemini-live", 180]]));

    // If the answering agent is also deleted, the entire call goes under "Agente apagado".
    expect((await call(deleteAgent, { method: "DELETE", cookie, params: { id: recepcao } })).status).toBe(200);
    read = await readCosts();
    expect(read.totalCents).toBe(20);
    expect(read.byAgent).toEqual([{ agentId: null, name: null, costCents: 20, calls: 1, unmeasuredCount: 0, estimatedCount: 0 }]);
    expect((await readCall(callId)).costByAgent).toEqual([{ agentId: null, name: null, costCents: 20, unmeasuredCount: 0, estimatedCount: 0 }]);
  });

  it("Deleting the answering agent leaves the destination agent's segment with that agent", async () => {
    const { cookie, agent, newCall, line, handoff, readCosts, readCall } = await team("cost-by-agent-deleted-first");
    const recepcao = await agent("Recepção");
    const agenda = await agent("Agenda");
    const callId = await newCall(recepcao, "openai-realtime", 0, 300);
    await handoff(callId, recepcao, agenda, 120, "gemini-live");
    await line(callId, recepcao, "openai-realtime", 10 * CENT, 110);
    await line(callId, agenda, "gemini-live", 10 * CENT, 290);
    expect((await call(deleteAgent, { method: "DELETE", cookie, params: { id: recepcao } })).status).toBe(200);
    const read = await readCosts();
    expect(read.totalCents).toBe(20);
    expect(read.byAgent).toEqual(
      expect.arrayContaining([
        { agentId: null, name: null, costCents: 10, calls: 1, unmeasuredCount: 0, estimatedCount: 0 },
        { agentId: agenda, name: "Agenda", costCents: 10, calls: 1, unmeasuredCount: 0, estimatedCount: 0 },
      ]),
    );
    expect((await readCall(callId)).costByAgent).toEqual([
      { agentId: null, name: null, costCents: 10, unmeasuredCount: 0, estimatedCount: 0 },
      { agentId: agenda, name: "Agenda", costCents: 10, unmeasuredCount: 0, estimatedCount: 0 },
    ]);
  });
});

describe("isolamento", () => {
  let x: Awaited<ReturnType<typeof team>>;
  let y: Awaited<ReturnType<typeof team>>;
  let callX: string;
  beforeAll(async () => {
    x = await team("cost-by-agent-x");
    y = await team("cost-by-agent-y");
    const recepcao = await x.agent("Recepção X");
    const agenda = await x.agent("Agenda X");
    callX = await x.newCall(recepcao, "openai-realtime", 0, 300);
    await x.handoff(callX, recepcao, agenda, 120, "gemini-live");
    await x.line(callX, recepcao, "openai-realtime", 10 * CENT, 110);
    await x.line(callX, agenda, "gemini-live", 10 * CENT, 290);
    const ownY = await y.agent("Recepção Y");
    const callY = await y.newCall(ownY, "simulated", 0, 60);
    await y.line(callY, ownY, "simulated", 3 * CENT, 50);
  });

  it("Costs for organization Y excludes organization X's agents, segments, and minutes", async () => {
    const read = await y.readCosts();
    expect(read.totalCents).toBe(3);
    expect(read.byAgent.map((row) => row.name)).toEqual(["Recepção Y"]);
    expect(read.byEngine.map((row) => [row.engine, row.callSeconds])).toEqual([["simulated", 60]]);
    expect((await x.readCosts()).totalCents).toBe(20);
  });

  it("Organization Y cannot see organization X's call or its costs by agent", async () => {
    const result = await call(getCall, { cookie: y.cookie, params: { id: callX } });
    expect([result.status, result.code]).toEqual([404, "not_found"]);
    expect(result.text).not.toContain("Agenda X");
    expect((await x.readCall(callX)).costByAgent).toHaveLength(2);
  });
});

// Adjustment 1 to slice 1e of URA. When routing through URA, `answered_at` is when URA answered, and menu
// time does not count for the engine. Start the first segment at `call_answered` only for a call with
// `ivr_started`. Without URA the behavior remains the same.
describe("Costs with URA", () => {
  it("URA→IA with 30 s of menu and 5 s of speech assigns 5 s to the engine. A call without URA still counts from `answered_at`", async () => {
    const { organizationId, agent, newCall, line, readCosts } = await team("cost-by-agent-ivr");
    const recepcao = await agent("Recepção");
    const event = (callId: string, kind: "ivr_started" | "call_answered", payload: Record<string, unknown>, second: number): Promise<void> =>
      withOrg(panel.app, organizationId, (q) => recordEvent(q, callId, kind, payload, at(second)));
    // URA answers at second 0, IA at 30, and the call ends at 35.
    const ivr = await newCall(recepcao, "openai-realtime", 0, 35);
    await event(ivr, "ivr_started", { menu_id: "00000000-0000-0000-0000-000000000000" }, 0);
    await event(ivr, "call_answered", { engine: "openai-realtime" }, 30);
    await line(ivr, recepcao, "openai-realtime", 3 * CENT, 34);
    // Without URA, a `call_answered` outside `answered_at` has no effect. Count 40 seconds as before.
    const plain = await newCall(recepcao, "gemini-live", 100, 140);
    await event(plain, "call_answered", { engine: "gemini-live" }, 110);
    await line(plain, recepcao, "gemini-live", 2 * CENT, 139);
    // A URA call that never reached IA (no `call_answered`) still starts counting at `answered_at`.
    const menuOnly = await newCall(recepcao, "simulated", 200, 220);
    await event(menuOnly, "ivr_started", { menu_id: "00000000-0000-0000-0000-000000000000" }, 200);
    await line(menuOnly, null, "simulated", CENT, 219);

    const read = await readCosts();
    expect(shape(read).byEngine).toEqual(
      expect.arrayContaining([
        { engine: "openai-realtime", costCents: 3, callSeconds: 5 },
        { engine: "gemini-live", costCents: 2, callSeconds: 40 },
        { engine: "simulated", costCents: 1, callSeconds: 20 },
      ]),
    );
    expect(read.byEngine).toHaveLength(3);
    // Except for the call with URA and IA, the panel matches the pre-4c result.
    const old = (await before(organizationId, { from: "2026-01-31", to: "2026-03-01" })).byEngine;
    expect(shape(read).byEngine.filter(({ engine }) => engine !== "openai-realtime")).toEqual(old.filter(({ engine }) => engine !== "openai-realtime"));
    expect(old.find(({ engine }) => engine === "openai-realtime")?.callSeconds).toBe(35);
    expect(read.totalCents).toBe(6);
  });
});
