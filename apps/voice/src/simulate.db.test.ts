// End-to-end simulation from the panel using the simulated engine, simulated transport, and database.
import { withOrg } from "@deskvoice/core";
import type { SimulatedScript } from "@deskvoice/voice-engine";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { DEMO_NOTE_TOOL, demoScript } from "./demo-script";
import { startSimulatedCall } from "./simulate";
import { callOf, createAgent, createOrganization, kindsOf, sessionHarness, simulatedSpeechMs } from "./testing/db";
import { manualTime, waitFor } from "./testing/helpers";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

describe("simulated call paced like a live call (issue #111)", { timeout: 120_000 }, () => {
  it("the caller speaks only after hearing the agent and the call ends and releases its transport", async () => {
    const organizationId = await createOrganization(app, "simulate-pace");
    const agentId = await createAgent(app, organizationId);
    const harness = await sessionHarness(app);
    const time = manualTime();
    const script: SimulatedScript = [
      { say: "Clínica Bem Viver, bom dia. Como posso ajudar?" },
      { expectUserAudio: 200, text: "Quero remarcar." },
      { say: "Claro, vou anotar o pedido." },
      { end: true },
    ];
    const call = await startSimulatedCall(harness.deps, { organizationId, agentId }, { script, tools: [], transportSchedule: time.schedule });
    if ("code" in call) throw new Error(call.message);
    let done = false;
    void call.session.done.then(() => (done = true));
    // Startup goes through the database. Advance the clock only after the call is answered.
    await waitFor(async () => (await kindsOf(app, call.callId)).includes("call_answered"), "the call to be answered");
    // Advance the call and transport clocks together by 20 every 20 ms. `setTimeout` yields to E/S each
    // loop. Hang-up (`finish`) waits for the database before calling `hangup`, so the clock cannot advance
    // beyond it. The loop bound is a fallback. The test owns the deadline.
    for (let turn = 0; !done && turn < 100_000; turn += 1) {
      time.advance(20);
      harness.clock.advance(20);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(done).toBe(true);

    const rows = await withOrg(app, organizationId, (q) =>
      q.many<{ at: Date; kind: string; payload: { text?: string } }>(
        "select at, kind, payload from call_events where call_id = $1 and kind in ('transcript_agent', 'transcript_user') order by at, id",
        [call.callId],
      ),
    );
    const userIndex = rows.findIndex((row) => row.kind === "transcript_user");
    const before = rows.slice(0, userIndex);
    const first = before[0];
    const user = rows[userIndex];
    if (!first || !user) throw new Error(`transcripts: ${JSON.stringify(rows.map((row) => row.kind))}`);
    // Play the entire recording notice and greeting before the caller's 200 ms. Before the fix, the test ran
    // only the 200 ms.
    const heardMs = before.reduce((total, row) => total + simulatedSpeechMs(row.payload.text ?? ""), 0);
    const gap = user.at.getTime() - first.at.getTime();
    expect(gap).toBeGreaterThanOrEqual(heardMs + 200);
    expect(gap).toBeLessThan(heardMs + 200 + 100);
    expect(call.transport.ended).toBe(true);
    await harness.approvals.close();
  });

  it("the call column and opening timeline event both identify a simulation rather than a phone call", async () => {
    const organizationId = await createOrganization(app, "simulate-channel");
    const agentId = await createAgent(app, organizationId);
    const harness = await sessionHarness(app);
    const call = await startSimulatedCall(harness.deps, { organizationId, agentId }, { script: [{ end: true }], tools: [] });
    if ("code" in call) throw new Error(call.message);
    expect((await callOf(app, call.callId)).channel).toBe("simulated");
    await waitFor(async () => (await kindsOf(app, call.callId)).includes("call_started"), "the call to start");
    const started = await withOrg(app, organizationId, (q) =>
      q.one<{ payload: { channel?: string } }>("select payload from call_events where call_id = $1 and kind = 'call_started'", [call.callId]),
    );
    expect(started?.payload.channel).toBe("simulated");
    await call.session.done;
    await harness.approvals.close();
  });
});

describe("simulated call with a caller number", { timeout: 120_000 }, () => {
  it("records the number as inbound with a simulated channel, so caller memory can identify it and exclude it from counts", async () => {
    const organizationId = await createOrganization(app, "simulate-from");
    const agentId = await createAgent(app, organizationId);
    const harness = await sessionHarness(app);
    const script: SimulatedScript = [{ say: "Bom dia." }, { end: true }];
    const call = await startSimulatedCall(harness.deps, { organizationId, agentId, fromE164: "+5531922221111" }, { script, tools: [] });
    if ("code" in call) throw new Error(call.message);
    const row = await withOrg(app, organizationId, (q) => q.one<{ direction: string; channel: string; from_e164: string | null }>("select direction, channel, from_e164 from calls where id = $1", [call.callId]));
    expect(row).toEqual({ direction: "inbound", channel: "simulated", from_e164: "+5531922221111" });
    call.transport.callerHangup();
    await call.session.done;
    await harness.approvals.close();
  });
});

describe("agent note in a simulated call (slice 3, #291)", { timeout: 120_000 }, () => {
  const PHONE = "+5531922221112";
  const script: SimulatedScript = [{ toolCall: { name: "remember_caller_note", args: { text: "Nota da simulada." } } }, { end: true }];
  const simulateWith = async (tools: string[], label: string) => {
    const organizationId = await createOrganization(app, label);
    const agentId = await createAgent(app, organizationId, { tools });
    const harness = await sessionHarness(app);
    // Without `tools` in the options, use the tools the simulation enables from the agent.
    const call = await startSimulatedCall(harness.deps, { organizationId, agentId, fromE164: PHONE }, { script });
    if ("code" in call) throw new Error(call.message);
    await call.session.done;
    await harness.approvals.close();
    const notes = await withOrg(app, organizationId, (q) => q.many<{ call_id: string; caller_e164: string }>("select call_id, caller_e164 from caller_notes"));
    return { callId: call.callId, notes };
  };

  it("with the note tool enabled, the simulated agent saves a note for the caller's number", async () => {
    const { callId, notes } = await simulateWith(["remember_caller_note"], "simulate-note-on");
    expect(notes).toEqual([{ call_id: callId, caller_e164: PHONE }]);
  });

  it("leaves the disabled note tool unavailable in simulation and saves no note", async () => {
    const { notes } = await simulateWith([], "simulate-note-off");
    expect(notes).toEqual([]);
  });

  it("the demo script saves a note only when the agent has the tool", () => {
    const steps = (note: boolean) => JSON.stringify(demoScript({ greet: true, canTransfer: false, note }));
    expect(steps(true)).toContain(DEMO_NOTE_TOOL);
    expect(steps(false)).not.toContain(DEMO_NOTE_TOOL);
  });
});
