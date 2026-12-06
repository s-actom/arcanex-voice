// Unanswered transfer without a completed return (Vapi slice 5a, adjustment 2, DESA-355). Run conversation
// and Asterisk together with fake ARI. Keep the call unanswered (`transfer_unanswered` rather than
// `transferred`) when nobody answers and it does not return. Send "Call them back" once and omit any return
// from the timeline.
import { withSystem } from "@deskvoice/core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { tasksOf } from "../../../packages/tools/test/helpers";
import type { AudioSocketCloseReason, AudioSocketConnection } from "./audiosocket";
import { AsteriskCalls } from "./asterisk-transport";
import { startCallSession } from "./call-session";
import { callOf, createAgent, createCall, createOrganization, createTrunk, eventsOf, fakeAri, kindsOf, manualEngine, sessionHarness, type SessionHarness } from "./testing/db";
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

const DESTINO = "+5531988887777";
const VOLTA = "7f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f";

function conexao(id: string): AudioSocketConnection & { closedLocally: boolean } {
  const closes: Array<(reason: AudioSocketCloseReason) => void> = [];
  const connection: AudioSocketConnection & { closedLocally: boolean } = {
    closedLocally: false,
    id,
    onAudio: () => undefined,
    onDtmf: () => undefined,
    onClose: (handler) => void closes.push(handler),
    sendAudio: () => undefined,
    clearAudio: () => undefined,
    spokenMs: () => 0,
    sendTone: () => Promise.resolve(),
    drained: async () => undefined,
    close: () => {
      connection.closedLocally = true;
      for (const handler of closes.splice(0)) handler("local");
    },
  };
  return connection;
}

async function cenario(label: string) {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, { engine: "manual", greeting: "Bom dia.", transferTo: DESTINO, tools: ["transfer_to_human"], transferReturnsToAgent: true });
  const trunkId = await createTrunk(app, organizationId);
  await harness?.approvals.close();
  const manual = manualEngine({ keyless: true });
  harness = await sessionHarness(app, [manual.engine]);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now());
  const ari = fakeAri();
  const calls = new AsteriskCalls({ ari, db: app, clock: harness.clock, log: () => undefined, schedule: harness.timers.schedule, newAudioId: () => VOLTA });
  const channelId = `channel-${label}`;
  calls.expect({ callId, channelId, organizationId, agentId, trunkId });
  const audio = conexao(callId);
  const attached = calls.attach(audio);
  if (!attached) throw new Error("not attached");
  const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport: attached.transport });
  await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
  manual.emit("toolCall", { id: "t-transfer", name: "transfer_to_human", args: { reason: "quer falar com o financeiro", summary: "Segunda via do boleto." } });
  // Asterisk returns the channel to Stasis only after AudioSocket closes.
  await waitFor(() => audio.closedLocally, "the audio to close for the transfer");
  const timers = (harness as SessionHarness).timers;
  return { organizationId, callId, channelId, ari, calls, session, timers };
}

const count = (kinds: string[], kind: string): number => kinds.filter((each) => each === kind).length;
/** Count "Call them back" notices. The tool's "Ligação transferida" goes out on every transfer and does not count here. */
const avisos = (callId: string) => withSystem(app, (q) => q.many<{ body: string }>("select body from notifications where call_id = $1 and body like '%Call them back%'", [callId]));

/** With no answer and no return, record unanswered once without `transfer_returned` and send one notice. */
async function confereNaoAtendida(organizationId: string, callId: string, session: { done: Promise<unknown> }, dialStatus: string): Promise<void> {
  expect(await session.done).toMatchObject({ status: "transferred", endReason: "transfer_unanswered" });
  expect(await callOf(app, callId)).toMatchObject({ status: "transferred", end_reason: "transfer_unanswered" });
  const events = await eventsOf(app, callId);
  const kinds = events.map((each) => each.kind);
  expect(kinds).not.toContain("transfer_returned");
  expect(count(kinds, "transfer_completed")).toBe(1);
  expect(events.find((each) => each.kind === "transfer_completed")?.payload).toMatchObject({ status: dialStatus, answered: false });
  expect(count(kinds, "call_ended")).toBe(1);
  expect(events.find((each) => each.kind === "call_ended")?.payload).toMatchObject({ status: "transferred", reason: "transfer_unanswered" });
  const sent = await avisos(callId);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body).toContain("Call them back");
  expect(sent[0]?.body).toContain(`No one answered the transfer to ${DESTINO} (${dialStatus})`);
  expect(sent[0]?.body).not.toContain("returned to the agent");
  const tasks = await tasksOf(app, organizationId);
  expect(tasks.filter((task) => task.kind === "review_call")).toHaveLength(1);
  expect(tasks.filter((task) => task.kind === "summarize_call")).toHaveLength(1);
}

describe("unanswered transfer with no return in a session", { timeout: 120_000 }, () => {
  it("if ARI rejects the return, records unanswered and sends one notice", async () => {
    const { organizationId, callId, channelId, ari, calls, session } = await cenario("failed-ari-refuses");
    await calls.afterAudio(channelId);
    ari.failing = true;
    await calls.transferEnded(channelId, "NOANSWER").catch(() => undefined);
    await confereNaoAtendida(organizationId, callId, session, "NOANSWER");
  });

  it("INVALIDARGS stays unanswered and sends one notice because it does not return", async () => {
    const { organizationId, callId, channelId, ari, calls, session } = await cenario("failed-other-status");
    await calls.afterAudio(channelId);
    await calls.transferEnded(channelId, "INVALIDARGS");
    expect(ari.log.filter((line) => line.includes("AUDIOSOCKET_UUID"))).toEqual([]);
    await confereNaoAtendida(organizationId, callId, session, "INVALIDARGS");
  });

  it("FAILED before dialing stays unanswered and sends one notice", async () => {
    const { organizationId, callId, channelId, ari, calls, session } = await cenario("failed-dial-failed");
    ari.failing = true;
    await calls.afterAudio(channelId).catch(() => undefined);
    await confereNaoAtendida(organizationId, callId, session, "FAILED");
  });

  it("if AudioSocket fails to reconnect within 5 s, records unanswered, omits a return event, and sends one notice", async () => {
    const { organizationId, callId, channelId, ari, calls, session, timers } = await cenario("failed-no-reconnect");
    await calls.afterAudio(channelId);
    await calls.transferEnded(channelId, "NOANSWER");
    expect(ari.log).toContain(`continue ${channelId} deskvoice-audio,s`);
    // Requesting return alone produces neither a return event nor a notice.
    expect(await kindsOf(app, callId)).not.toContain("transfer_returned");
    expect(await avisos(callId)).toEqual([]);
    expect(timers.fire(5000)).toBe(1);
    await confereNaoAtendida(organizationId, callId, session, "NOANSWER");
    await waitFor(() => ari.log.includes(`hangup ${channelId}`), "the channel to be hung up");
    // A late connection does not belong to the call and leaves its records unchanged.
    expect(calls.resume(conexao(VOLTA))).toBe(false);
    await calls.channelDestroyed(channelId, "Normal Clearing");
    await confereNaoAtendida(organizationId, callId, session, "NOANSWER");
  });

  it("if the caller hangs up before AudioSocket reconnects, records unanswered and sends one notice", async () => {
    const { organizationId, callId, channelId, calls, session } = await cenario("failed-hangup-before-reconnect");
    await calls.afterAudio(channelId);
    await calls.transferEnded(channelId, "NOANSWER");
    await calls.channelDestroyed(channelId, "Normal Clearing");
    await confereNaoAtendida(organizationId, callId, session, "NOANSWER");
    expect(calls.resume(conexao(VOLTA))).toBe(false);
  });

  it("if the caller hangs up while transfer_completed is being written on return, records unanswered and sends one notice", async () => {
    // Probe from review 7071769356 (R11). Hang-up arrives after `continue deskvoice-audio` and before
    // writing the return `transfer_completed` finishes.
    const { organizationId, callId, channelId, ari, calls, session } = await cenario("failed-hangup-while-recording");
    await calls.afterAudio(channelId);
    const ended = calls.transferEnded(channelId, "NOANSWER");
    while (!ari.log.includes(`continue ${channelId} deskvoice-audio,s`)) await new Promise((resolve) => setImmediate(resolve));
    await calls.channelDestroyed(channelId, "Normal Clearing");
    await ended;
    await confereNaoAtendida(organizationId, callId, session, "NOANSWER");
    expect(calls.resume(conexao(VOLTA))).toBe(false);
  });

  it("if the caller hangs up before Asterisk accepts the return, sends one notice as if still ringing", async () => {
    // The channel disappears during `continue deskvoice-audio`, then ARI refuses the return. The caller hung
    // up while ringing (`CALLER_HANGUP`), distinct from a return that failed to reconnect.
    const { organizationId, callId, channelId, ari, calls, session } = await cenario("failed-hangup-during-continue");
    await calls.afterAudio(channelId);
    let refuse: () => void = () => undefined;
    const continuing = new Promise<void>((_resolve, reject) => (refuse = () => reject(new Error("Channel not found"))));
    ari.continueDialplan = () => continuing;
    const ended = calls.transferEnded(channelId, "NOANSWER");
    while (!ari.log.some((line) => line.includes("AUDIOSOCKET_UUID"))) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const destroyed = calls.channelDestroyed(channelId, "Normal Clearing");
    await new Promise((resolve) => setImmediate(resolve));
    refuse();
    await Promise.all([destroyed, ended]);
    expect(await session.done).toMatchObject({ status: "transferred" });
    const events = await eventsOf(app, callId);
    const kinds = events.map((each) => each.kind);
    expect(kinds).not.toContain("transfer_returned");
    expect(count(kinds, "transfer_completed")).toBe(1);
    expect(events.find((each) => each.kind === "transfer_completed")?.payload).toMatchObject({ status: "CALLER_HANGUP", answered: false });
    const sent = await avisos(callId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain("Call them back");
    const tasks = await tasksOf(app, organizationId);
    expect(tasks.filter((task) => task.kind === "review_call")).toHaveLength(1);
  });

  it("AudioSocket reconnect during the transfer_completed write emits transfer_returned afterward", async () => {
    const { callId, channelId, ari, calls, session } = await cenario("failed-resume-while-recording");
    await calls.afterAudio(channelId);
    const ended = calls.transferEnded(channelId, "NOANSWER");
    while (!ari.log.includes(`continue ${channelId} deskvoice-audio,s`)) await new Promise((resolve) => setImmediate(resolve));
    expect(calls.resume(conexao(VOLTA))).toBe(true);
    await ended;
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_returned"), "the return to be recorded");
    const kinds = await kindsOf(app, callId);
    expect(count(kinds, "transfer_completed")).toBe(1);
    expect(count(kinds, "transfer_returned")).toBe(1);
    expect(kinds.indexOf("transfer_completed")).toBeLessThan(kinds.indexOf("transfer_returned"));
    expect(await avisos(callId)).toEqual([]);
    expect((await callOf(app, callId)).ended_at).toBeNull();
    session.stop("process_shutdown");
    await session.done;
  });

  it("records the return only when audio reconnects and continues without a notice", async () => {
    const { callId, channelId, calls, session } = await cenario("failed-control-returns");
    await calls.afterAudio(channelId);
    await calls.transferEnded(channelId, "NOANSWER");
    expect(await kindsOf(app, callId)).not.toContain("transfer_returned");
    expect(calls.resume(conexao(VOLTA))).toBe(true);
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_returned"), "the return to be recorded");
    const kinds = await kindsOf(app, callId);
    expect(kinds.indexOf("transfer_completed")).toBeLessThan(kinds.indexOf("transfer_returned"));
    expect(count(kinds, "transfer_returned")).toBe(1);
    expect(await avisos(callId)).toEqual([]);
    expect((await callOf(app, callId)).ended_at).toBeNull();
    // The return segment ends without a note or follow-up and the channel disappears. Send the return
    // segment's end notice once and keep the call from becoming unanswered.
    session.stop("process_shutdown");
    await session.done;
    await calls.channelDestroyed(channelId, "Normal Clearing");
    const sent = await avisos(callId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain("returned to the agent");
    expect((await callOf(app, callId)).end_reason).toBe("process_shutdown");
  });
});
