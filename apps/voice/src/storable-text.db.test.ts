// Clean model or transcript text the database rejects (`U+0000` and lone surrogates) before writing so the
// tool acts and the timeline shows tool attempts and speech.
import { withSystem } from "@deskvoice/core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { startCallSession } from "./call-session";
import { createAgent, createCall, createOrganization, eventsOf, kindsOf, manualEngine, manualTransport, sessionHarness, setHandoffTargets, type AgentOptions, type ManualEngine, type SessionHarness } from "./testing/db";
import { waitFor } from "./testing/helpers";

const { app, owner } = openTestDbs();
let harness: SessionHarness | undefined;

afterEach(async () => {
  await harness?.approvals.close();
  harness = undefined;
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

async function answered(label: string, agent: AgentOptions, manual: ManualEngine, other?: AgentOptions) {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, { engine: "manual", greeting: "Bom dia.", callerIdleGuard: false, ...agent });
  if (other) await setHandoffTargets(app, agentId, [await createAgent(app, organizationId, other)]);
  await harness?.approvals.close();
  harness = await sessionHarness(app, [manual.engine]);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now(), "inbound");
  const transport = manualTransport();
  const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
  await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
  return { organizationId, callId, transport, session };
}

const payloadsOf = async (callId: string, kind: string) => (await eventsOf(app, callId)).filter((event) => event.kind === kind).map((event) => event.payload);

describe("text that cannot be stored in PostgreSQL", { timeout: 120_000 }, () => {
  it("end_call with U+0000 in the reason still ends the call and tool_called shows the sanitized reason", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, session } = await answered("storable-end", { tools: ["end_call"] }, manual);
    manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "Fim\u0000." } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect(manual.toolResults[0]?.result).toMatchObject({ ok: true });
    expect(await session.done).toMatchObject({ status: "completed", endReason: "end_call" });
    expect(transport.hangups).toBe(1);
    expect(await payloadsOf(callId, "tool_called")).toEqual([{ name: "end_call", args: { reason: "Fim." } }]);
  });

  it("create_task with U+0000 in the details creates a follow-up with sanitized text", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, session } = await answered("storable-task", { tools: ["create_task"] }, manual);
    manual.emit("toolCall", { id: "t1", name: "create_task", args: { title: "Retornar", details: "Ligar\u0000 para Maria." } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect(manual.toolResults[0]?.result).toMatchObject({ ok: true });
    const details = await withSystem(app, async (q) => (await q.many<{ details: string }>("select details from follow_ups where call_id = $1", [callId])).map((row) => row.details));
    expect(details).toEqual(["Ligar para Maria."]);
    expect(await payloadsOf(callId, "tool_result")).toEqual([expect.objectContaining({ name: "create_task", ok: true })]);
    transport.callerHangup();
    await session.done;
  });

  it("removes U+0000 from caller speech before storing it in the timeline", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, session } = await answered("storable-speech", {}, manual);
    manual.emit("transcript", { speaker: "user", text: "Oi\u0000 tudo bem" });
    await waitFor(async () => (await kindsOf(app, callId)).includes("transcript_user"), "the caller's speech");
    expect((await payloadsOf(callId, "transcript_user")).map((payload) => payload.text)).toEqual(["Oi tudo bem"]);
    transport.callerHangup();
    await session.done;
  });

  it("transfer_to_agent with U+0000 in the summary records the handoff and passes the summary without that character", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, session } = await answered("storable-handoff", {}, manual, { name: "Vendas", engine: "manual", greeting: null, tools: [] });
    manual.emit("toolCall", { id: "t1", name: "transfer_to_agent", args: { agent: "Vendas", reason: "comprar", summary: "Quer\u0000 vendas." } });
    await waitFor(async () => (await kindsOf(app, callId)).includes("tool_result"), "the tool result");
    expect(await payloadsOf(callId, "agent_handoff")).toEqual([expect.objectContaining({ reason: "comprar", summary: "Quer vendas." })]);
    expect(await payloadsOf(callId, "tool_result")).toEqual([expect.objectContaining({ name: "transfer_to_agent", ok: true })]);
    expect(manual.configs).toHaveLength(2);
    expect(manual.configs[1]?.instructions).toContain("Quer vendas.");
    expect(JSON.stringify(manual.configs[1])).not.toContain("\\u0000");
    transport.callerHangup();
    await session.done;
  });
});
