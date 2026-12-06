// Pipeline latency beside the selection (slice 5c, docs/specs/2026-11-17-motor-de-voz-em-pipeline.md,
// section 3.5): median `pipeline_turn_latency` from the agent's recent calls, with tool turns counted
// separately. Without measured turns, the page says "sem medida ainda".
import { withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { NOW, call, createOrganization, createUser, insert, startPanel } from "../../../../../test/kit";
import { GET as latencyOf } from "./[id]/pipeline-latency/route";
import { POST as createAgent } from "./route";

const panel = startPanel();
afterAll(() => panel.close());

async function team(label: string) {
  const organizationId = await createOrganization(panel.app, label);
  const cookie = (await createUser(panel.app, organizationId, "owner")).cookie;
  const newAgent = async (name: string): Promise<string> => ((await call(createAgent, { method: "POST", cookie, body: { name, engine: "simulated" } })).data as { id: string }).id;
  let minute = 0;
  /** One agent call with one latency event per turn. Each new call is more recent than the previous one. */
  const callWith = async (agentId: string, turns: Array<Record<string, unknown>>): Promise<string> => {
    minute += 1;
    const startedAt = new Date(NOW.getTime() - 86_400_000 + minute * 60_000);
    const callId = await insert(
      panel.app,
      organizationId,
      "insert into calls (organization_id, agent_id, direction, channel, status, started_at, answered_at, ended_at, engine, cost_cents) values ($1, $2, 'inbound', 'phone', 'completed', $3, $3, $3, 'pipeline', 0) returning id",
      [organizationId, agentId, startedAt],
    );
    await withSystem(panel.app, async (q) => {
      for (const [n, payload] of turns.entries()) {
        await q.exec("insert into call_events (organization_id, call_id, at, kind, payload) values ($1, $2, $3, 'pipeline_turn_latency', $4)", [
          organizationId,
          callId,
          new Date(startedAt.getTime() + (n + 1) * 1000),
          JSON.stringify(payload),
        ]);
      }
    });
    return callId;
  };
  return { cookie, newAgent, callWith };
}

const turn = (totalMs: unknown, extra: Record<string, unknown> = {}) => ({ endpointMs: 100, brainFirstTextMs: 200, voiceFirstAudioMs: 100, totalMs, endFromArrival: false, tool: false, ...extra });

describe("Agent Pipeline latency (slice 5c)", () => {
  it("With no measured calls, returns null for both groups and includes the target", async () => {
    const { cookie, newAgent } = await team("latencia vazia");
    const agentId = await newAgent("Sem ligação");
    expect((await call(latencyOf, { cookie, params: { id: agentId } })).data).toEqual({ recentCalls: 20, goalP50Ms: 1200, withoutTool: null, withTool: null });
  });

  it("Returns separate medians for turns with and without tools", async () => {
    const { cookie, newAgent, callWith } = await team("latencia mediana");
    const agentId = await newAgent("Recepção");
    await callWith(agentId, [turn(1000), turn(2000)]);
    await callWith(agentId, [turn(1400), turn(9000, { tool: true }), turn(7000, { tool: true })]);
    expect((await call(latencyOf, { cookie, params: { id: agentId } })).data).toMatchObject({
      withoutTool: { turns: 3, calls: 2, p50Ms: 1400 },
      withTool: { turns: 2, calls: 1, p50Ms: 8000 },
    });
  });

  it("Attributes the turn to the agent who answered, using the event's `agentId` after a handoff", async () => {
    const { cookie, newAgent, callWith } = await team("latencia passagem");
    const first = await newAgent("Recepção");
    const second = await newAgent("Financeiro");
    // Reception answered and handed off to Finance, so Finance owns the second turn.
    await callWith(first, [turn(1000), turn(3000, { agentId: second })]);
    expect((await call(latencyOf, { cookie, params: { id: first } })).data).toMatchObject({ withoutTool: { turns: 1, p50Ms: 1000 }, withTool: null });
    expect((await call(latencyOf, { cookie, params: { id: second } })).data).toMatchObject({ withoutTool: { turns: 1, p50Ms: 3000 }, withTool: null });
  });

  it("Includes only the last 20 calls and omits the event with no numeric value", async () => {
    const { cookie, newAgent, callWith } = await team("latencia recentes");
    const agentId = await newAgent("Recepção");
    // Exclude the oldest slow call. Include the next 20 calls, all at 1 seconds.
    await callWith(agentId, [turn(60_000), turn(60_000), turn(60_000)]);
    for (let n = 0; n < 20; n++) await callWith(agentId, [turn(1000), turn("rápido")]);
    expect((await call(latencyOf, { cookie, params: { id: agentId } })).data).toMatchObject({ withoutTool: { turns: 20, calls: 20, p50Ms: 1000 } });
  });

  it("An unknown agent returns 404", async () => {
    const { cookie } = await team("latencia 404");
    expect((await call(latencyOf, { cookie, params: { id: "0c000000-0000-4000-8000-0000000000ff" } })).status).toBe(404);
  });
});
