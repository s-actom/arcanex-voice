// Cost per pipeline component (slice 5c, docs/specs/2026-11-17-motor-de-voz-em-pipeline.md). Call detail
// shows transcription, brain, and voice costs. Costs totals them by component. No measured price or no
// ledger entry never appears as zero. Direct calls stay the same. Brain outcome classification (R4) writes
// `brain:<id>` without an agent on any call and stays outside component costs.
import { withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { NOW, call, createOrganization, createUser, insert, startPanel } from "../../../../test/kit";
import { POST as createAgent } from "./agents/route";
import { GET as getCall } from "./calls/[id]/route";
import { GET as costs } from "./system/costs/route";

const panel = startPanel();
afterAll(() => panel.close());

const CENT = 1_000_000; // micro-centavos
const at = (seconds: number): Date => new Date(NOW.getTime() - 3_600_000 + seconds * 1000);

async function team(label: string) {
  const organizationId = await createOrganization(panel.app, label);
  const cookie = (await createUser(panel.app, organizationId, "owner")).cookie;
  const agentId = ((await call(createAgent, { method: "POST", cookie, body: { name: `Agente ${label}`, engine: "simulated" } })).data as { id: string }).id;
  const newCall = (engine: string): Promise<string> =>
    insert(
      panel.app,
      organizationId,
      "insert into calls (organization_id, agent_id, direction, channel, status, started_at, answered_at, ended_at, engine, cost_cents) values ($1, $2, 'inbound', 'phone', 'completed', $3, $3, $4, $5, 0) returning id",
      [organizationId, agentId, at(0), at(60), engine],
    );
  /** One ledger entry. `agent: false` means an entry outside a segment, such as outcome classification. */
  const line = (callId: string, engine: string, microcents: number, options: { measured?: boolean; estimated?: boolean; model?: string; agent?: boolean; when?: number } = {}): Promise<string> =>
    insert(
      panel.app,
      organizationId,
      "insert into usage_ledger (organization_id, call_id, agent_id, engine, model, seconds, cost_cents, cost_microcents, cost_measured, cost_estimated, at) values ($1, $2, $3, $4, $5, 0, round($6::numeric / 1000000)::int, $6, $7, $8, $9) returning id",
      [organizationId, callId, options.agent === false ? null : agentId, engine, options.model ?? null, microcents, options.measured ?? true, options.estimated ?? false, at(options.when ?? 90)],
    );
  return { organizationId, cookie, agentId, newCall, line };
}

interface PieceRow {
  piece: string;
  id: string | null;
  label: string | null;
  model: string | null;
  costCents: number;
  lines: number;
  unmeasuredCount: number;
  estimatedCount: number;
}
interface EngineRow {
  engine: string;
  source: string | null;
  piece: string | null;
  label: string;
  costCents: number;
  unmeasuredCount: number;
  estimatedCount: number;
  priceCheckedOn: string | null;
}

describe("Pipeline component costs (slice 5c)", () => {
  it("Call details show each component's cost in speaking order, mark unmeasured and estimated lines, and show classification outside the component list", async () => {
    const { cookie, newCall, line } = await team("peca detalhe");
    const callId = await newCall("pipeline");
    await line(callId, "transcriber:simulated", 2 * CENT, { when: 91 });
    await line(callId, "brain:openai", 5 * CENT, { model: "gpt-5-nano", when: 92 });
    // A request canceled late (estimated cost) and a model with no price (unmeasured cost) on the same
    // brain.
    await line(callId, "brain:openai", 1 * CENT, { model: "gpt-5-nano", estimated: true, when: 93 });
    await line(callId, "synthesizer:elevenlabs", 0, { measured: false, model: "eleven_flash_v2_5", when: 94 });
    // Brain outcome classification runs after the call without an agent.
    await line(callId, "brain:openai", 3 * CENT, { model: "gpt-5-mini", agent: false, when: 200 });

    const detail = (await call(getCall, { cookie, params: { id: callId } })).data as { costByPiece: PieceRow[]; unmeasuredCount: number; estimatedCount: number };
    expect(detail.costByPiece).toEqual([
      { piece: "transcriber", id: "simulated", label: "Simulated transcriber (no key required)", model: null, costCents: 2, lines: 1, unmeasuredCount: 0, estimatedCount: 0 },
      { piece: "brain", id: "openai", label: "OpenAI", model: "gpt-5-nano", costCents: 6, lines: 2, unmeasuredCount: 0, estimatedCount: 1 },
      { piece: "synthesizer", id: "elevenlabs", label: expect.stringContaining("ElevenLabs"), model: "eleven_flash_v2_5", costCents: 0, lines: 1, unmeasuredCount: 1, estimatedCount: 0 },
    ]);
    // The call total continues to include the full ledger, including classification.
    expect(detail).toMatchObject({ unmeasuredCount: 1, estimatedCount: 1 });
  });

  it("A component with no ledger entries stays listed with `lines: 0` and no ID", async () => {
    const { cookie, newCall, line } = await team("peca sem linha");
    const callId = await newCall("pipeline");
    await line(callId, "transcriber:simulated", 2 * CENT);
    await line(callId, "brain:openai", 5 * CENT, { model: "gpt-5-nano" });
    const detail = (await call(getCall, { cookie, params: { id: callId } })).data as { costByPiece: PieceRow[] };
    expect(detail.costByPiece.map((row) => [row.piece, row.id, row.lines])).toEqual([
      ["transcriber", "simulated", 1],
      ["brain", "openai", 1],
      ["synthesizer", null, 0],
    ]);
  });

  it("A direct-engine call has no component list even when the ledger includes classification by a brain", async () => {
    const { cookie, newCall, line } = await team("peca motor direto");
    const callId = await newCall("gemini-live");
    await line(callId, "gemini-live", 7 * CENT);
    await line(callId, "brain:openai", 3 * CENT, { model: "gpt-5-mini", agent: false, when: 200 });
    const detail = (await call(getCall, { cookie, params: { id: callId } })).data as { costByPiece: PieceRow[] };
    expect(detail.costByPiece).toEqual([]);
  });

  it("A call handed to a Pipeline agent gains a component list by handoff", async () => {
    const { organizationId, cookie, newCall, line } = await team("peca passagem");
    const callId = await newCall("gemini-live");
    await line(callId, "gemini-live", 7 * CENT);
    await withSystem(panel.app, (q) =>
      q.exec("insert into call_events (organization_id, call_id, at, kind, payload) values ($1, $2, $3, 'agent_handoff', $4)", [organizationId, callId, at(30), JSON.stringify({ engine: "pipeline" })]),
    );
    await line(callId, "brain:openai", 5 * CENT, { model: "gpt-5-nano" });
    const detail = (await call(getCall, { cookie, params: { id: callId } })).data as { costByPiece: PieceRow[] };
    expect(detail.costByPiece.map((row) => [row.piece, row.id, row.costCents])).toEqual([
      ["transcriber", null, 0],
      ["brain", "openai", 5],
      ["synthesizer", null, 0],
    ]);
  });

  it("Costs use the same sum for each named component, with brain classification listed separately as before", async () => {
    const { cookie, newCall, line } = await team("peca custos");
    const first = await newCall("pipeline");
    await line(first, "transcriber:simulated", 2 * CENT);
    await line(first, "brain:openai", 5 * CENT, { model: "gpt-5-nano" });
    await line(first, "synthesizer:elevenlabs", 0, { measured: false });
    await line(first, "brain:openai", 3 * CENT, { model: "gpt-5-mini", agent: false, when: 200 });
    const second = await newCall("pipeline");
    await line(second, "brain:openai", 4 * CENT, { model: "gpt-5-nano", estimated: true });
    await line(second, "synthesizer:elevenlabs", 1 * CENT);

    const read = (await call(costs, { cookie })).data as { byEngine: EngineRow[] };
    const byKey = new Map(read.byEngine.map((row) => [`${row.engine}|${row.piece ?? ""}`, row]));
    expect(byKey.get("transcriber:simulated|transcriber")).toMatchObject({ label: "Simulated transcriber (no key required)", costCents: 2, unmeasuredCount: 0, estimatedCount: 0, priceCheckedOn: null });
    expect(byKey.get("brain:openai|brain")).toMatchObject({ label: "OpenAI", costCents: 9, unmeasuredCount: 0, estimatedCount: 1 });
    expect(byKey.get("synthesizer:elevenlabs|synthesizer")).toMatchObject({ costCents: 1, unmeasuredCount: 1 });
    // Classification uses the pre-5c row with no component and its raw label.
    expect(byKey.get("brain:openai|")).toMatchObject({ source: null, piece: null, label: "brain:openai", costCents: 3 });
    expect(read.byEngine).toHaveLength(4);
  });

  it("Without components, Costs keeps the direct-engine rows and adds only `piece: null`", async () => {
    const { cookie, newCall, line } = await team("peca custos direto");
    const callId = await newCall("simulated");
    await line(callId, "simulated", 12 * CENT);
    const read = (await call(costs, { cookie })).data as { byEngine: EngineRow[] };
    expect(read.byEngine).toEqual([expect.objectContaining({ engine: "simulated", source: null, piece: null, costCents: 12 })]);
  });
});
