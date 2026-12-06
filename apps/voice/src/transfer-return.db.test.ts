// Unanswered transfer returns to the agent (Vapi slice 5a, DESA-345) on the conversation side:
// `transferring` state, return segment, and a single end operation for each path.
import { recordingPath, withSystem } from "@deskvoice/core";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { notificationsOf, putSetting, tasksOf } from "../../../packages/tools/test/helpers";
import { startCallSession, TRANSFER_RETURN_GREETINGS } from "./call-session";
import { approvalsOf, callOf, createAgent, createCall, createOrganization, eventsOf, kindsOf, ledgerOf, manualEngine, manualTransport, sessionHarness, type AgentOptions, type ManualEngine, type ManualTransport, type SessionHarness } from "./testing/db";
import { AFTER_CLOSE_MS, AFTER_WORDS_MS, WHILE_SPEAKING_MS, WITHOUT_WORDS_MS } from "./silence-guard";
import { waitFor } from "./testing/helpers";
import type { TransferOptions, TransferOutcome } from "./transport";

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

const DESTINO = "+5531988887777";
const PEDIDO = { reason: "quer falar com o financeiro", summary: "Cliente quer a segunda via do boleto de outubro." };

/** Test transport for a returning channel. Keep the transfer pending until the test reports its outcome. */
interface ReturningTransport extends ManualTransport {
  transfers: Array<{ to: string; options: TransferOptions | undefined }>;
  /** Resolve the pending transfer as Asterisk would. */
  endTransfer(outcome: TransferOutcome): void;
}

function returningTransport(): ReturningTransport {
  const base = manualTransport();
  let pending: ((outcome: TransferOutcome) => void) | undefined;
  const transport: ReturningTransport = Object.assign(base, {
    canReturnFromTransfer: true,
    transfers: [] as ReturningTransport["transfers"],
    async transfer(to: string, options?: TransferOptions): Promise<TransferOutcome | void> {
      transport.transferredTo = to;
      transport.transfers.push({ to, options });
      if (!options?.returnIfUnanswered) return;
      return new Promise<TransferOutcome>((resolve) => (pending = resolve));
    },
    endTransfer(outcome: TransferOutcome) {
      pending?.(outcome);
      pending = undefined;
    },
  });
  return transport;
}

async function scene(label: string, agent: AgentOptions = {}) {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, { engine: "manual", greeting: "Bom dia.", transferTo: DESTINO, tools: ["transfer_to_human", "notify_human"], ...agent });
  await harness?.approvals.close();
  const manual = manualEngine({ keyless: true });
  harness = await sessionHarness(app, [manual.engine]);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now());
  const transport = returningTransport();
  const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
  await waitFor(() => manual.configs.length === 1, "the engine to open");
  await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
  return { organizationId, agentId, callId, transport, session, manual, harness };
}

/** The agent requests transfer and the test waits for dialing to start. */
async function askTransfer(manual: ManualEngine, transport: ReturningTransport): Promise<void> {
  manual.emit("toolCall", { id: "t-transfer", name: "transfer_to_human", args: PEDIDO });
  await waitFor(() => transport.transfers.length === 1, "the transfer to be dialed");
}

/** What Asterisk writes on return (`asterisk-transport.ts`) before conversation resumes. */
async function asteriskRecordsReturn(organizationId: string, callId: string, status: string): Promise<void> {
  await withSystem(app, async (q) => {
    await q.exec("insert into call_events (organization_id, call_id, kind, payload, at) values ($1, $2, 'transfer_completed', $3, now())", [organizationId, callId, JSON.stringify({ to: DESTINO, status, answered: false })]);
    await q.exec("insert into call_events (organization_id, call_id, kind, payload, at) values ($1, $2, 'transfer_returned', $3, now())", [organizationId, callId, JSON.stringify({ status })]);
  });
}

const count = (kinds: string[], kind: string): number => kinds.filter((each) => each === kind).length;
const tasksOfKind = async (organizationId: string, kind: string) => (await tasksOf(app, organizationId)).filter((task) => task.kind === kind);
const unansweredNotices = async (organizationId: string) => (await notificationsOf(app, organizationId)).filter((notice) => notice.body.includes("Call them back"));

describe("transfer that returns to the agent", { timeout: 120_000 }, () => {
  it("closes the engine while dialing, writes no call_ended or tasks, and sends caller audio nowhere", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-dialing");
    manual.emit("usage", { seconds: 30 });
    await askTransfer(manual, transport);

    expect(transport.transfers[0]).toMatchObject({ to: DESTINO, options: { returnIfUnanswered: true } });
    expect(manual.closed).toBe(1);
    const kinds = await kindsOf(app, callId);
    expect(kinds).toContain("transfer_started");
    expect(kinds).not.toContain("call_ended");
    // Send the transfer tool's notification without queuing the end-of-call summary or review.
    expect((await tasksOf(app, organizationId)).map((task) => task.kind)).toEqual(["deliver_notification"]);
    expect(await callOf(app, callId)).toMatchObject({ status: "in_progress" });

    // During 45 seconds of dialing, the engine hears no audio and incurs no cost.
    const before = manual.audioBytes;
    transport.callerAudio(45_000, 3000);
    (harness as SessionHarness).clock.advance(45_000);
    expect(manual.audioBytes).toBe(before);
    expect((await ledgerOf(app, callId)).map((row) => row.seconds)).toEqual([30]);

    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    // The return segment hears the caller.
    transport.callerAudio(100, 3000);
    expect(manual.audioBytes).toBeGreaterThan(before);
    transport.callerHangup();
    await session.done;
    expect((await ledgerOf(app, callId)).reduce((sum, row) => sum + row.seconds, 0)).toBe(30);
  });

  it("after no answer, opens the return segment with the fixed greeting, no transfer_to_human, and the reason and summary", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-noanswer");
    await askTransfer(manual, transport);
    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");

    const back = manual.configs[1];
    expect(back?.greeting).toBe(TRANSFER_RETURN_GREETINGS["pt-BR"]);
    expect(back?.tools.map((tool) => tool.name)).toEqual(["notify_human"]);
    expect(back?.instructions).toContain("Nobody answered the transfer to a teammate (NOANSWER)");
    expect(back?.instructions).toContain("Do not try to transfer again");
    expect(back?.instructions).toContain(PEDIDO.reason);
    expect(back?.instructions).toContain(PEDIDO.summary);
    expect(manual.configs[0]?.tools.map((tool) => tool.name)).toContain("transfer_to_human");

    // The agent leaves a message, so someone owns the next step and "Call them back" does not go out.
    manual.emitOn(1, "toolCall", { id: "t-notify", name: "notify_human", args: { message: "Ligar de volta para a segunda via do boleto.", urgency: "normal" } });
    await waitFor(() => manual.toolResults.some((each) => each.id === "t-notify"), "the notice to be sent");
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });

    const kinds = await kindsOf(app, callId);
    expect(count(kinds, "call_ended")).toBe(1);
    expect(await tasksOfKind(organizationId, "summarize_call")).toHaveLength(1);
    expect(await tasksOfKind(organizationId, "review_call")).toHaveLength(1);
    expect(await unansweredNotices(organizationId)).toEqual([]);
    // Timeline order: transfer, transfer outcome, return, then the agent's next action.
    const order = kinds.filter((kind) => ["transfer_started", "transfer_completed", "transfer_returned", "human_notified", "call_ended"].includes(kind));
    expect(order.slice(-4)).toEqual(["transfer_completed", "transfer_returned", "human_notified", "call_ended"]);
  });

  it("when the return segment ends without a message or follow-up, sends one callback notice saying the line returned", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-no-follow-up");
    await askTransfer(manual, transport);
    await asteriskRecordsReturn(organizationId, callId, "BUSY");
    transport.endTransfer({ returned: true, status: "BUSY" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    transport.callerHangup();
    await session.done;

    const notices = await unansweredNotices(organizationId);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toContain("No one answered the transfer to +5531988887777 (BUSY).");
    expect(notices[0]?.body).toContain("returned to the agent");
    expect(notices[0]?.body).toContain(PEDIDO.reason);
    // Use the return segment's end reason because the call did not end at transfer.
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "caller_hangup" });
    expect(count(await kindsOf(app, callId), "call_ended")).toBe(1);
  });

  it("when answered, runs finalization once at transfer completion without controlling the phone line", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-answered");
    await askTransfer(manual, transport);
    transport.endTransfer({ returned: false, status: "ANSWER" });
    expect(await session.done).toMatchObject({ status: "transferred", endReason: "transferred" });
    expect([transport.hangups, transport.closes, transport.transfers.length]).toEqual([0, 0, 1]);
    expect(manual.configs).toHaveLength(1);
    expect(count(await kindsOf(app, callId), "call_ended")).toBe(1);
    expect(await tasksOfKind(organizationId, "summarize_call")).toHaveLength(1);
    expect(await tasksOfKind(organizationId, "review_call")).toHaveLength(1);
  });

  it("caller hang-up during ringing finalizes once as a hang-up and does not return", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-caller-hangup");
    await askTransfer(manual, transport);
    transport.endTransfer({ returned: false, status: "CALLER_HANGUP" });
    expect(await session.done).toMatchObject({ status: "transferred", endReason: "transferred" });
    expect(manual.configs).toHaveLength(1);
    expect([transport.hangups, transport.closes]).toEqual([0, 0]);
    expect(count(await kindsOf(app, callId), "call_ended")).toBe(1);
    expect(await tasksOfKind(organizationId, "summarize_call")).toHaveLength(1);
  });

  it("with return off, ends the call before transfer and does not wait to return the transport", async () => {
    const { callId, transport, session, manual } = await scene("return-off", { transferReturnsToAgent: false });
    await askTransfer(manual, transport);
    expect(await session.done).toMatchObject({ status: "transferred", endReason: "transferred" });
    expect(transport.transfers[0]).toEqual({ to: DESTINO, options: undefined });
    expect(count(await kindsOf(app, callId), "call_ended")).toBe(1);
  });

  it("neither the tool nor the spending cap triggers a second transfer on the return segment", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-no-loop", { costCeilingCents: 100 });
    await askTransfer(manual, transport);
    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");

    // The model requests a tool no longer available. Reject without dialing again.
    manual.emitOn(1, "toolCall", { id: "t-again", name: "transfer_to_human", args: PEDIDO });
    await waitFor(() => manual.toolResults.some((each) => each.id === "t-again"), "the refusal");
    expect(manual.toolResults.find((each) => each.id === "t-again")?.result).toMatchObject({ ok: false });
    // Reaching the cap on return plays a goodbye and ends the call without
    // "vou passar você para uma pessoa".
    manual.emitOn(1, "usage", { seconds: 61 });
    await waitFor(() => manual.said.length > 0, "the farewell");
    expect(manual.said.at(-1)).not.toMatch(/passar você para uma pessoa/);
    (harness as SessionHarness).timers.fire(6000);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "cost_ceiling" });
    expect(transport.transfers).toHaveLength(1);
    expect(count(await kindsOf(app, callId), "transfer_started")).toBe(1);
  });

  it("the closing engine's last usage puts the call over cap during dialing, so the return segment starts with a farewell without ending the transfer early", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-ceiling-while-dialing", { costCeilingCents: 100 });
    await askTransfer(manual, transport);
    manual.emitOn(0, "usage", { seconds: 61 });
    await waitFor(async () => (await ledgerOf(app, callId)).length === 1, "the last usage to be metered");
    expect(manual.said).toEqual([]);
    (harness as SessionHarness).timers.fire(6000);
    expect(await kindsOf(app, callId)).not.toContain("call_ended");

    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.said.length > 0, "the farewell of the return leg");
    expect(manual.said.at(-1)).not.toMatch(/passar você para uma pessoa/);
    (harness as SessionHarness).timers.fire(6000);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "cost_ceiling" });
    expect(transport.transfers).toHaveLength(1);
  });

  it("a late end or error from the closed engine does not end dialing", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-engine-closed-while-dialing");
    await askTransfer(manual, transport);
    manual.emitOn(0, "closed", "ended");
    manual.emitOn(0, "closed", "socket_error");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await kindsOf(app, callId)).not.toContain("call_ended");
    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    expect(await kindsOf(app, callId)).not.toContain("engine_failed");
  });

  it("maximum duration includes time in Dial; if it expires there, starts the return segment with a farewell", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-duration", { maxCallSeconds: 60 });
    await askTransfer(manual, transport);
    (harness as SessionHarness).clock.advance(70_000);
    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.said.some((text) => /tempo máximo/.test(text)), "the max duration farewell");
    (harness as SessionHarness).timers.fire(6000);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "max_duration" });
  });

  it("shuts down during dialing, finalizes once as a transfer, and informs the transport", async () => {
    const { callId, transport, session, manual } = await scene("return-stop");
    await askTransfer(manual, transport);
    session.stop("shutdown");
    expect(await session.done).toMatchObject({ status: "transferred", endReason: "transferred" });
    expect(transport.transfers[0]?.options?.signal?.aborted).toBe(true);
    expect([transport.hangups, transport.closes]).toEqual([0, 0]);
    expect(count(await kindsOf(app, callId), "call_ended")).toBe(1);
    // If dialing ends later, write nothing more.
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(manual.configs).toHaveLength(1);
    expect(count(await kindsOf(app, callId), "call_ended")).toBe(1);
  });

  it("pauses the silence guard through Dial, even past its deadline (V12)", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-guard-still");
    const h = harness as SessionHarness;
    await askTransfer(manual, transport);
    // The closed session emits a late speech signal because the provider takes time to stop.
    manual.emitOn(0, "callerActivity", { words: true });
    manual.emitOn(0, "callerActivity", { words: false });
    for (const delay of [AFTER_WORDS_MS, WITHOUT_WORDS_MS, WHILE_SPEAKING_MS, AFTER_CLOSE_MS]) {
      h.clock.advance(delay);
      expect(h.timers.fire(delay), `${delay}`).toBe(0);
    }
    expect(manual.callerTurnsClosed).toBe(0);
    expect(manual.said).toEqual([]);
    expect(await kindsOf(app, callId)).not.toContain("caller_unanswered");
    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    transport.callerHangup();
    await session.done;
  });

  it("does not trigger the duration limit during Dial (X5)", async () => {
    const { callId, transport, session, manual } = await scene("return-duration-still", { maxCallSeconds: 60 });
    const h = harness as SessionHarness;
    expect(h.timers.held()).toContain(60_000);
    await askTransfer(manual, transport);
    h.clock.advance(60_000);
    expect(h.timers.fire(60_000)).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(manual.said).toEqual([]);
    expect(await kindsOf(app, callId)).not.toContain("call_ended");
    transport.endTransfer({ returned: false, status: "ANSWER" });
    expect(await session.done).toMatchObject({ status: "transferred", endReason: "transferred" });
  });

  it("releases a tool waiting for approval when transfer begins (X10)", async () => {
    const { callId, transport, session, manual } = await scene("return-release-approval", { tools: ["transfer_to_human", "request_approval"] });
    manual.emit("toolCall", { id: "t-approval", name: "request_approval", args: { question: "Posso dar 10% de desconto?", context: "Cliente antiga." } });
    await waitFor(async () => (await approvalsOf(app, callId)).some((each) => each.status === "pending"), "the approval to wait");
    manual.emit("toolCall", { id: "t-transfer", name: "transfer_to_human", args: PEDIDO });
    // Without releasing the approval wait, dialing would block behind an approval that this test never
    // resolves.
    await waitFor(() => transport.transfers.length === 1, "the transfer to be dialed");
    const results = (await eventsOf(app, callId)).filter((each) => each.kind === "tool_result" && each.payload.name === "request_approval");
    expect(results).toHaveLength(1);
    transport.endTransfer({ returned: false, status: "ANSWER" });
    await session.done;
  });

  it("runs no tools during dialing (X12)", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-no-tool-while-dialing");
    await askTransfer(manual, transport);
    manual.emitOn(0, "toolCall", { id: "t-late", name: "notify_human", args: { message: "Ligar de volta.", urgency: "normal" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const kinds = await kindsOf(app, callId);
    expect(kinds).not.toContain("human_notified");
    expect(count(kinds, "tool_called")).toBe(1);
    expect(manual.toolResults.some((each) => each.id === "t-late")).toBe(false);
    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    transport.callerHangup();
    await session.done;
  });

  it("a message from before the transfer does not suppress the callback notice; only one from the return segment counts (X9)", async () => {
    const { organizationId, callId, transport, session, manual } = await scene("return-notice-before");
    manual.emit("toolCall", { id: "t-before", name: "notify_human", args: { message: "Cliente quer falar com o financeiro.", urgency: "normal" } });
    await waitFor(() => manual.toolResults.some((each) => each.id === "t-before"), "the notice before the transfer");
    expect(await kindsOf(app, callId)).toContain("human_notified");
    await askTransfer(manual, transport);
    await asteriskRecordsReturn(organizationId, callId, "NOANSWER");
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    transport.callerHangup();
    await session.done;
    expect(await unansweredNotices(organizationId)).toHaveLength(1);
  });

  it("if the caller gives up while ringing, records caller hang-up and trims unplayed audio from the recording (X17)", async () => {
    const organizationId = await createOrganization(app, "return-caller-gone");
    const agentId = await createAgent(app, organizationId, { engine: "manual", greeting: "Bom dia.", transferTo: DESTINO, tools: ["transfer_to_human"] });
    await putSetting(app, organizationId, "calls.recording_enabled", true, false);
    await harness?.approvals.close();
    const manual = manualEngine({ keyless: true });
    harness = await sessionHarness(app, [manual.engine]);
    const callId = await createCall(app, organizationId, agentId, harness.clock.now());
    const transport = returningTransport();
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const session = startCallSession({ ...harness.deps, recordingsDir: dir }, { organizationId, callId, agentId, transport });
    await waitFor(async () => (await kindsOf(app, callId)).includes("recording_notice"), "the notice event");
    // Send 20 seconds of speech at once. 5 seconds have played when transfer starts.
    manual.emit("audio", Buffer.alloc(20 * 8000 * 2, 1));
    harness.clock.advance(5000);
    await askTransfer(manual, transport);
    transport.endTransfer({ returned: false, status: "CALLER_HANGUP" });
    await session.done;
    const wav = await readFile(recordingPath(dir, organizationId, callId));
    expect(wav.readUInt32LE(40) / (8000 * 2 * 2)).toBeLessThan(5.5);
    await rm(dir, { recursive: true, force: true });
  });
});
