// Transfer with return (Vapi slice 5a) together with "ainda está aí?" (slice 9), DESA-356 and DESA-367. Run
// conversation and Asterisk together with fake ARI. While the destination rings, the caller is waiting
// silently. The guard must neither prompt nor hang up. Acting at 28 seconds would end the transfer
// (`transferred`) during the 45-second ring and leave NOANSWER with no conversation to return to. Start a
// fresh guard for the return segment.
import { withSystem } from "@deskvoice/core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import type { AudioSocketCloseReason, AudioSocketConnection } from "./audiosocket";
import { AsteriskCalls } from "./asterisk-transport";
import { IDLE_ASK, IDLE_ASK_AGAIN, IDLE_END_MS, IDLE_FAREWELL, IDLE_FIRST_MS, IDLE_SECOND_MS } from "./caller-idle";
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
const VOLTA = "3b9d6c1e-2f4a-4c8b-9e7d-1a0f5c3b2d64";
/** Ring longer than the guard's 28 seconds (10 + 10 + 8) and shorter than 45 seconds for `Dial`. */
const TOQUE_MS = 40_000;

function conexao(id: string): AudioSocketConnection & { closedLocally: boolean; hangup(): void } {
  const closes: Array<(reason: AudioSocketCloseReason) => void> = [];
  const connection: AudioSocketConnection & { closedLocally: boolean; hangup(): void } = {
    closedLocally: false,
    // The caller hung up, so AudioSocket closes on the other side.
    hangup: () => {
      for (const handler of closes.splice(0)) handler("hangup");
    },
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

async function cenario(label: string, options: { callerIdleGuard?: boolean } = {}) {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, { engine: "manual", greeting: "Bom dia.", transferTo: DESTINO, tools: ["transfer_to_human"], ...options });
  const trunkId = await createTrunk(app, organizationId);
  await harness?.approvals.close();
  const manual = manualEngine({ keyless: true });
  harness = await sessionHarness(app, [manual.engine]);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now());
  await withSystem(app, (q) => q.exec("update calls set from_e164 = '+5531999998888', to_e164 = '+553130000099' where id = $1", [callId]));
  const ari = fakeAri();
  const calls = new AsteriskCalls({ ari, db: app, clock: harness.clock, log: () => undefined, schedule: harness.timers.schedule, newAudioId: () => VOLTA });
  const channelId = `channel-${label}`;
  calls.expect({ callId, channelId, organizationId, agentId, trunkId });
  const audio = conexao(callId);
  const attached = calls.attach(audio);
  if (!attached) throw new Error("not attached");
  const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport: attached.transport });
  await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
  return { callId, channelId, calls, audio, session, manual, harness };
}

/** Advance time and fire all due timers in batches, including timers scheduled by callbacks before the target time. */
function passa(timers: SessionHarness["timers"], clock: SessionHarness["clock"], ms: number): void {
  clock.advance(ms);
  for (let round = 0; round < 6; round++) for (const delay of new Set(timers.held())) if (delay <= ms) timers.fire(delay);
}

describe("idle guard on transfer with return", { timeout: 120_000 }, () => {
  it("40 s of unanswered ringing starts no idle prompt or hang-up; after NOANSWER, the return segment resets the guard", async () => {
    const { callId, channelId, calls, audio, session, manual, harness } = await cenario("idle-while-ringing");
    let done = false;
    void session.done.then(() => (done = true));

    // The agent speaks to start the guard, then asks for the person.
    manual.emit("audio", Buffer.alloc(320));
    manual.emit("toolCall", { id: "t-transfer", name: "transfer_to_human", args: { reason: "quer falar com o financeiro", summary: "Segunda via do boleto." } });
    await waitFor(() => audio.closedLocally, "the audio to close for the transfer");
    await calls.afterAudio(channelId);
    // The tool finished while dialing, and its `toolFinished` cannot rearm the guard.
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_started"), "the transfer to start");
    await new Promise((resolve) => setImmediate(resolve));

    passa(harness.timers, harness.clock, TOQUE_MS);
    await new Promise((resolve) => setImmediate(resolve));
    expect(manual.said).not.toContain(IDLE_ASK["pt-BR"]);
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
    expect(await kindsOf(app, callId)).not.toContain("call_ended");
    expect(await callOf(app, callId)).toMatchObject({ status: "in_progress" });
    expect(done).toBe(false);

    // With no answer, the channel comes back and the return segment opens a new engine.
    await calls.transferEnded(channelId, "NOANSWER");
    expect(calls.resume(conexao(VOLTA))).toBe(true);
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_returned"), "the return to be recorded");
    // Before the agent first speaks in the return segment, the new guard does not count silence.
    expect(harness.timers.held().filter((delay) => delay >= IDLE_FIRST_MS && delay < TOQUE_MS)).toEqual([]);

    // When the agent speaks and the caller stays quiet on the return segment, all three actions use the new
    // guard's deadlines.
    manual.emitOn(1, "audio", Buffer.alloc(320));
    // Count the full deadline from the end of this 20 ms utterance. Do not inherit any elapsed ring time.
    expect(harness.timers.held()).toContain(20 + IDLE_FIRST_MS);
    harness.clock.advance(20 + IDLE_FIRST_MS);
    expect(harness.timers.fire(20 + IDLE_FIRST_MS)).toBe(1);
    expect(manual.said.filter((text) => text === IDLE_ASK["pt-BR"])).toHaveLength(1);
    harness.clock.advance(IDLE_SECOND_MS);
    expect(harness.timers.fire(IDLE_SECOND_MS)).toBe(1);
    harness.clock.advance(IDLE_END_MS);
    expect(harness.timers.fire(IDLE_END_MS)).toBe(1);
    // Play the goodbye and then hang up.
    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_silent" });
    const events = await eventsOf(app, callId);
    expect(events.filter((event) => event.kind === "caller_idle").map((event) => event.payload)).toEqual([
      { action: "asked", silentMs: IDLE_FIRST_MS },
      { action: "asked_again", silentMs: IDLE_FIRST_MS + IDLE_SECOND_MS },
      { action: "ended", silentMs: IDLE_FIRST_MS + IDLE_SECOND_MS + IDLE_END_MS },
    ]);
    const kinds = events.map((event) => event.kind);
    // Every guard action belongs to the return segment after `transfer_returned`.
    expect(kinds.indexOf("caller_idle")).toBeGreaterThan(kinds.indexOf("transfer_returned"));
    expect(kinds.filter((kind) => kind === "call_ended")).toHaveLength(1);
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "caller_silent" });
  });

  it("with the agent's idle guard off, it does not restart on return and 40 s of silence records neither caller_idle nor caller_silent", async () => {
    const { callId, channelId, calls, audio, session, manual, harness } = await cenario("idle-off-return", { callerIdleGuard: false });
    let done = false;
    void session.done.then(() => (done = true));

    manual.emit("audio", Buffer.alloc(320));
    manual.emit("toolCall", { id: "t-transfer", name: "transfer_to_human", args: { reason: "quer falar com o financeiro", summary: "Segunda via do boleto." } });
    await waitFor(() => audio.closedLocally, "the audio to close for the transfer");
    await calls.afterAudio(channelId);
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_started"), "the transfer to start");
    await new Promise((resolve) => setImmediate(resolve));
    passa(harness.timers, harness.clock, TOQUE_MS);
    await new Promise((resolve) => setImmediate(resolve));

    await calls.transferEnded(channelId, "NOANSWER");
    const volta = conexao(VOLTA);
    expect(calls.resume(volta)).toBe(true);
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_returned"), "the return to be recorded");

    // After the agent speaks on return, the caller stays silent for 40 seconds. The agent's flag still
    // applies. No deadline arms, nothing plays, and the call stays active.
    manual.emitOn(1, "audio", Buffer.alloc(320));
    expect(harness.timers.held()).not.toContain(20 + IDLE_FIRST_MS);
    passa(harness.timers, harness.clock, TOQUE_MS);
    await new Promise((resolve) => setImmediate(resolve));
    for (const text of [IDLE_ASK, IDLE_ASK_AGAIN, IDLE_FAREWELL].flatMap((byLanguage) => Object.values(byLanguage))) expect(manual.said).not.toContain(text);
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
    expect(await kindsOf(app, callId)).not.toContain("call_ended");
    expect(await callOf(app, callId)).toMatchObject({ status: "in_progress", end_reason: null });
    expect(done).toBe(false);

    // The caller hangs up, so use their end reason rather than the silence reason.
    volta.hangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
  });
});
