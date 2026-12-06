// End-to-end incoming WhatsApp call in voice. Fake WaCalls provides HTTP, SSE, and a real WebRTC peer with a
// `pcm` channel at 16 kHz. Use a test-controlled engine and a real database.
import { encryptSecret, INBOUND_LIMIT_SETTING, whatsappCallsWanted, withSystem } from "@deskvoice/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { notificationsOf, putSetting } from "../../../packages/tools/test/helpers";
import type { CallSession } from "./call-session";
import { silentLogger } from "./log";
import { callOf, callsOf, createAgent, createOrganization, createPhoneNumber, createTrunk, eventsOf, kindsOf, manualEngine, secretKey, sessionHarness, type ManualEngine, type SessionHarness } from "./testing/db";
import { LOOPBACK_PEER, startFakeWacalls, type FakeCall } from "./testing/fake-wacalls";
import { manualTime, waitFor } from "./testing/helpers";
import { answerByMenu, createIvrMenu } from "./testing/ivr";
import { failureTone } from "./transport";
import { unavailableNotice } from "./unavailable";
import { wacallsSessionName } from "./wacalls-client";
import { createWhatsAppCalls, type WhatsAppCalls } from "./whatsapp-calls";

const { app, owner } = openTestDbs();
const wacalls = await startFakeWacalls();
afterAll(async () => {
  await wacalls.stop();
  await app.close();
  await owner.close();
});

const NUMBER = "+553133330000";
const CALLER = "+5531988887777";

let engine: ManualEngine;
let harness: SessionHarness;
let time: ReturnType<typeof manualTime>;
let channel: WhatsAppCalls;
let sessions: CallSession[];
beforeEach(async () => {
  wacalls.requests.length = 0;
  wacalls.state.refuseAccept = false;
  engine = manualEngine();
  harness = await sessionHarness(app, [engine.engine]);
  time = manualTime();
  sessions = [];
  channel = createWhatsAppCalls(wacalls.options, {
    schedule: time.schedule,
    log: silentLogger,
    answer: { db: app, clock: harness.clock, now: time.now, session: harness.deps, onSession: (session) => void sessions.push(session), peerConfig: LOOPBACK_PEER },
  });
  channel.listen();
  await waitFor(() => wacalls.streams() >= 1, "the events stream");
});
afterEach(async () => {
  for (const session of sessions) session.stop("test_over");
  // Queued speech plays only while the cadence clock advances.
  let over = false;
  void Promise.all(sessions.map((session) => session.done)).then(() => (over = true));
  await pump(() => over, "the calls to end");
  channel.close();
  await harness.approvals.close();
  // A call still ringing in the fake would appear in the next test's connection snapshot and the process
  // would answer it as it does for calls that rang during a listener outage.
  for (const call of wacalls.calls.values()) wacalls.hangUp(call);
  // The stopped listener ignores new events (`listenWacalls` ignores arrivals after `stop`). The fake drops
  // any open channels so the next test counts only its own.
  wacalls.dropStreams();
});

/** An organization with a number connected in WaCalls and an answering agent if requested. */
async function connected(label: string, options: { agent?: "none" | "disabled"; key?: boolean; transferTo?: string; tools?: string[] } = {}) {
  const organizationId = await createOrganization(app, label);
  const agentId = options.agent === "none" ? null : await createAgent(app, organizationId, { engine: "manual", enabled: options.agent !== "disabled", greeting: "Clínica Bem Viver, bom dia.", transferTo: options.transferTo ?? null, tools: options.tools });
  if (options.key !== false) await putSetting(app, organizationId, "engine.manual.api_key", encryptSecret("sk-teste", secretKey));
  await withSystem(app, (q) =>
    q.exec("insert into whatsapp_call_sessions (organization_id, session_name, service_wanted, status, phone_e164, agent_id) values ($1, $2, true, 'connected', $3, $4)", [
      organizationId,
      wacallsSessionName(organizationId),
      NUMBER,
      agentId,
    ]),
  );
  const session = wacalls.paired(wacallsSessionName(organizationId), NUMBER.slice(1));
  return { organizationId, agentId, ring: (peer = `${CALLER.slice(1)}@s.whatsapp.net`, peerPhone?: string) => wacalls.ring(session, peer, peerPhone) };
}

const callPaths = (call: FakeCall): string[] =>
  wacalls.requests.filter((request) => request.path.split("/")[5] === call.id).map((request) => `${request.method} ${request.path.split("/")[6] ?? call.id}`);
/** Advance the cadence clock until the condition holds, in 20 ms chunks. */
const pump = <T>(probe: () => T | Promise<T>, what: string) =>
  waitFor(async () => {
    time.advance(20);
    return probe();
  }, what);
/** Drop SSE and wait for reconnect to deliver `call-list`. */
async function reconnect(): Promise<void> {
  wacalls.dropStreams();
  await waitFor(() => {
    time.advance(1000);
    return wacalls.streams() >= 1;
  }, "the events stream back");
}
const answeredCall = async (organizationId: string) => (await waitFor(async () => (await callsOf(app, organizationId)).find((call) => call.status === "in_progress"), "the call in progress")).id;

describe("inbound WhatsApp calls and answer", { timeout: 60_000 }, () => {
  it("answers immediately after exchanging SDP under a call-specific owner, then opens with the notice and greeting", async () => {
    const { organizationId, agentId, ring } = await connected("wa-answer");
    const call = ring();
    const callId = await answeredCall(organizationId);
    const clientId = `deskvoice-call-${callId}`;
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept"]);
    expect(call.offers).toEqual([clientId]);
    expect(call.owner).toBe(clientId);
    expect(await callOf(app, callId)).toMatchObject({ direction: "inbound", channel: "whatsapp", agent_id: agentId, from_e164: CALLER, to_e164: NUMBER, engine: "manual" });
    // The call becomes `in_progress` before the session records the notice. Wait for the first three events.
    const opening = await waitFor(async () => {
      const events = await eventsOf(app, callId);
      return events.length >= 3 ? events.slice(0, 3) : null;
    }, "the first three events");
    expect(opening).toEqual([
      { kind: "call_started", payload: { direction: "inbound", from: CALLER, to: NUMBER, agentId, channel: "whatsapp" } },
      { kind: "call_answered", payload: { engine: "manual" } },
      { kind: "recording_notice", payload: { text: expect.any(String) } },
    ]);
    expect(engine.configs[0]?.greeting).toMatch(/^Esta ligação .* Clínica Bem Viver, bom dia\.$/);
  });

  it("sends agent speech only after WhatsApp audio comes up at 16 kHz and delivers caller speech to the engine at 8 kHz", async () => {
    const { organizationId, ring } = await connected("wa-audio");
    const call = ring();
    await answeredCall(organizationId);
    engine.emit("audio", Buffer.alloc(3200, 1));
    time.advance(1000);
    expect(call.leg?.received ?? []).toEqual([]);
    wacalls.connectMedia(call);
    await pump(() => (call.leg?.received.length ?? 0) >= 12, "the greeting and some silence");
    const frames = call.leg?.received ?? [];
    expect(frames.every((frame) => frame.length === 640)).toBe(true);
    expect(frames.slice(0, 10).every((frame) => frame.some((byte) => byte !== 0))).toBe(true);
    expect(frames[11]?.every((byte) => byte === 0)).toBe(true);

    // The caller sent nothing for these 240 ms. The engine receives silence and turn detection proceeds.
    const silence = engine.audioBytes;
    expect(silence).toBeGreaterThan(0);
    // With no clock advance, no new silence is added. Only actual voice arrives now.
    wacalls.speak(call, Buffer.alloc(1920, 2));
    await waitFor(() => engine.audioBytes - silence === 960, "the caller audio at 8 kHz");
  });

  it("records caller hang-up without sending WaCalls a duplicate hang-up request", async () => {
    const { organizationId, ring } = await connected("wa-caller-hangup");
    const call = ring();
    const callId = await answeredCall(organizationId);
    wacalls.connectMedia(call);
    wacalls.hangUp(call);
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to close");
    expect(await callOf(app, callId)).toMatchObject({ end_reason: "caller_hangup" });
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept"]);
  });

  it("at the agent duration limit, plays the farewell before hanging up through WaCalls", async () => {
    const { organizationId, ring } = await connected("wa-agent-ends");
    const call = ring();
    const callId = await answeredCall(organizationId);
    wacalls.connectMedia(call);
    expect(harness.timers.fire(600_000)).toBe(1);
    expect(engine.said.at(-1)).toMatch(/tempo máximo/);
    harness.timers.fire(6000);
    await pump(() => call.status === "ended", "the DELETE");
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept", `DELETE ${call.id}`]);
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to close");
    expect(await callOf(app, callId)).toMatchObject({ end_reason: "max_duration" });
  });

  it("omits the transfer tool on this channel and refuses a transfer even if the engine calls it", async () => {
    const { organizationId, ring } = await connected("wa-transfer", { transferTo: "+5531977776666", tools: ["transfer_to_human", "notify_human"] });
    ring();
    const callId = await answeredCall(organizationId);
    expect(engine.configs.at(-1)?.tools.map((tool) => tool.name)).toEqual(["notify_human"]);
    engine.emit("toolCall", { id: "t1", name: "transfer_to_human", args: { reason: "pediu uma pessoa", summary: "Quer falar com a recepção." } });
    await waitFor(() => engine.toolResults.length === 1, "the tool result");
    expect(engine.toolResults[0]?.result).toMatchObject({ ok: false });
    expect(await kindsOf(app, callId)).not.toContain("transfer_started");
  });

  it("mid-call engine failure gives the caller a failure tone, notifies the dashboard, and hangs up without transfer", async () => {
    const { organizationId, ring } = await connected("wa-engine-drops", { transferTo: "+5531977776666" });
    const call = ring();
    const callId = await answeredCall(organizationId);
    wacalls.connectMedia(call);
    engine.emit("closed", "provider_error");
    await pump(() => call.status === "ended", "the DELETE");
    const tone = Buffer.concat(call.leg?.received ?? []).filter((byte) => byte !== 0).length;
    expect(tone).toBeGreaterThan(failureTone().filter((byte) => byte !== 0).length);
    await waitFor(async () => (await callOf(app, callId)).status === "failed", "the call to close");
    expect(await callOf(app, callId)).toMatchObject({ end_reason: "engine_failed" });
    expect(await kindsOf(app, callId)).not.toContain("transfer_started");
    expect((await notificationsOf(app, organizationId)).at(-1)?.body).toMatch(/dropped during a call.*The call ended/);
  });

  it("without an engine key, answers, plays a failure tone, hangs up, and notifies the dashboard", async () => {
    const { organizationId, ring } = await connected("wa-no-key", { key: false });
    const call = ring();
    await waitFor(() => call.owner !== null, "the accept");
    wacalls.connectMedia(call);
    await pump(() => call.status === "ended", "the DELETE");
    expect(Buffer.concat(call.leg?.received ?? []).some((byte) => byte !== 0)).toBe(true);
    const [refused] = await callsOf(app, organizationId);
    expect(refused).toMatchObject({ status: "refused", end_reason: "engine_not_configured" });
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/is not ready/);
  });

  it("if WaCalls refuses to answer, marks the call failed and notifies the dashboard without requesting hang-up", async () => {
    const { organizationId, ring } = await connected("wa-accept-refused");
    wacalls.state.refuseAccept = true;
    const call = ring();
    const [failed] = await waitFor(async () => {
      const calls = await callsOf(app, organizationId);
      return calls[0]?.status === "failed" ? calls : null;
    }, "the failed call");
    expect(failed).toMatchObject({ end_reason: "whatsapp_answer_failed" });
    expect(await kindsOf(app, failed?.id ?? "")).toEqual(["call_ended"]);
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/could not answer.*kept ringing on the phone/);
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept"]);

    // WaCalls saved our ownership before failing, so the next snapshot keeps the call active. An orphan from
    // another process in the same snapshot proves it was read.
    expect(call.owner).toMatch(/^deskvoice-call-/);
    const session = wacalls.byName(wacallsSessionName(organizationId));
    if (!session) throw new Error("no WaCalls session");
    const leftover = wacalls.answeredBy(session, "deskvoice-call-00000000-0000-0000-0000-000000000000");
    await reconnect();
    await waitFor(() => leftover.status === "ended", "the leftover call ended");
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept"]);
    expect(call.status).toBe("ringing");
    wacalls.hangUp(call);
  });
});

describe("WhatsApp keeps ringing on the phone when the agent does not answer", { timeout: 60_000 }, () => {
  /** Refuse with a row, event, and notice without contacting WaCalls for that call. */
  async function refusedBy(organizationId: string, call: FakeCall) {
    const [refused] = await waitFor(async () => {
      const calls = (await callsOf(app, organizationId)).filter((row) => row.status === "refused");
      return calls.length > 0 ? calls : null;
    }, "the refused call");
    expect(callPaths(call)).toEqual([]);
    expect(call.status).toBe("ringing");
    return { refused, events: await eventsOf(app, refused?.id ?? ""), notices: await notificationsOf(app, organizationId) };
  }

  it("restores the ninth digit on a mobile number received from WhatsApp without it", async () => {
    const { organizationId, ring } = await connected("wa-ninth-digit", { agent: "none" });
    const { refused } = await refusedBy(organizationId, ring("553188887777:28@s.whatsapp.net"));
    expect(refused).toMatchObject({ from_e164: CALLER });
  });

  it("for a hidden number, uses the number supplied by the offer and restores the ninth digit", async () => {
    const { organizationId, ring } = await connected("wa-peer-phone", { agent: "none" });
    const { refused } = await refusedBy(organizationId, ring("62440234549366:28@lid", "553188887777@s.whatsapp.net"));
    expect(refused).toMatchObject({ from_e164: CALLER });
  });

  it("a hidden number without a supplied phone number remains unidentified", async () => {
    const { organizationId, ring } = await connected("wa-lid-only", { agent: "none" });
    const { refused } = await refusedBy(organizationId, ring("62440234549366:28@lid"));
    expect(refused).toMatchObject({ from_e164: null });
  });

  it("no agent selected", async () => {
    const { organizationId, ring } = await connected("wa-no-agent", { agent: "none" });
    const { refused, events, notices } = await refusedBy(organizationId, ring());
    expect(refused).toMatchObject({ end_reason: "no_agent", from_e164: CALLER, to_e164: NUMBER });
    expect(events).toEqual([{ kind: "call_refused", payload: { reason: "no_agent", from: CALLER, to: NUMBER, channel: "whatsapp" } }]);
    expect(notices[0]?.body).toBe(
      `A WhatsApp call from ${CALLER} to ${NUMBER} kept ringing on the phone because no agent was assigned to the number. Assign an agent in Phone line → WhatsApp calls.`,
    );
  });

  it("disabled agent", async () => {
    const { organizationId, ring } = await connected("wa-agent-off", { agent: "disabled" });
    const { refused, notices } = await refusedBy(organizationId, ring());
    expect(refused).toMatchObject({ end_reason: "agent_disabled" });
    expect(notices[0]?.body).toBe(
      `A WhatsApp call from ${CALLER} to ${NUMBER} kept ringing on the phone because its assigned agent is disabled. Enable it or choose another agent under Phone line → WhatsApp calls.`,
    );
  });

  it("an active carrier call counts toward the shared inbound limit", async () => {
    const { organizationId, agentId, ring } = await connected("wa-limit");
    await putSetting(app, organizationId, INBOUND_LIMIT_SETTING, 1, false);
    await withSystem(app, (q) =>
      q.exec("insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, started_at) values ($1, $2, 'inbound', 'whatsapp', '+5531911112222', '+553144445555', 'in_progress', $3)", [
        organizationId,
        agentId,
        harness.clock.now(),
      ]),
    );
    const { refused, events, notices } = await refusedBy(organizationId, ring());
    expect(refused).toMatchObject({ end_reason: "inbound_limit_reached" });
    expect(events[0]?.payload).toMatchObject({ reason: "inbound_limit_reached", channel: "whatsapp", limit: 1 });
    expect(notices[0]?.body).toMatch(/because 1 carrier and WhatsApp calls were already in progress/);
  });

  it("an active WhatsApp call holds a slot against the next inbound call", async () => {
    const { organizationId, ring } = await connected("wa-limit-two");
    await putSetting(app, organizationId, INBOUND_LIMIT_SETTING, 1, false);
    const first = ring();
    await answeredCall(organizationId);
    const second = ring();
    await refusedBy(organizationId, second);
    expect(callPaths(first)).toEqual(["POST webrtc", "POST accept"]);
  });
});

describe("WhatsApp calls for a suspended organization", { timeout: 60_000 }, () => {
  it("answers on the same transport only to play the unavailable prompt, then hangs up without opening the engine; another organization keeps taking calls", async () => {
    const suspended = await connected("wa-suspended");
    const active = await connected("wa-suspended-other");
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = now(), suspended_reason = 'teste da fatia 4a' where id = $1", [suspended.organizationId]));

    const call = suspended.ring();
    const [refused] = await waitFor(async () => {
      const rows = await callsOf(app, suspended.organizationId);
      return rows.length > 0 ? rows : null;
    }, "the refused call");
    expect(refused).toMatchObject({ status: "refused", end_reason: "organization_suspended", agent_id: suspended.agentId, from_e164: CALLER, to_e164: NUMBER });
    expect(await eventsOf(app, refused?.id ?? "")).toEqual([{ kind: "call_refused", payload: { reason: "organization_suspended", from: CALLER, to: NUMBER, channel: "whatsapp" } }]);

    // Answer with its own owner as for a conversation. Play the message only when audio is active, then hang
    // up.
    await waitFor(() => call.status === "connected" || callPaths(call).includes("POST accept"), "the call to be answered");
    wacalls.connectMedia(call);
    await pump(() => call.status === "ended", "the DELETE after the notice");
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept", `DELETE ${call.id}`]);
    const notice = await unavailableNotice("pt-BR");
    const received = Buffer.concat(call.leg?.received ?? []);
    // At 16 kHz, speech takes twice as many bytes as at 8 kHz. Any remainder is silence between utterances.
    expect(received.length).toBeGreaterThanOrEqual(notice.length * 2 - 640);
    expect(received.some((byte) => byte !== 0)).toBe(true);

    // No engine opens and no notice is sent. The call retains its original state.
    expect(engine.configs).toEqual([]);
    expect(await notificationsOf(app, suspended.organizationId)).toEqual([]);
    expect(await callOf(app, refused?.id ?? "")).toMatchObject({ status: "refused", end_reason: "organization_suspended", channel: "whatsapp", engine: null });

    // The other organization's agent answers through its engine in the same process.
    const other = active.ring();
    await answeredCall(active.organizationId);
    expect(engine.configs).toHaveLength(1);
    wacalls.connectMedia(other);
  });
});

// DESA-591: in 30/11, caller audio stopped arriving. The conversation received only generated padding
// silence and recorded nothing. The call now writes `caller_audio_missing`.
describe("WhatsApp call ended without caller sound", { timeout: 60_000 }, () => {
  /** Answer, say `connected`, accept caller `send`, then have the caller hang up `ms` after `connected`. */
  async function talked(label: string, ms: number, send: (call: FakeCall) => Promise<void> = async () => undefined) {
    const { organizationId, ring } = await connected(label);
    const call = ring();
    const callId = await answeredCall(organizationId);
    // Advance the clock to `ms` after `connected` leaves WaCalls. Include the wait for the first chunk.
    const from = time.now();
    wacalls.connectMedia(call);
    await pump(() => (call.leg?.received.length ?? 0) >= 1, "the first frame");
    await send(call);
    time.advance(from + ms - time.now());
    wacalls.hangUp(call);
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to close");
    return { callId, call };
  }
  /** The caller sends these chunks and each crosses the transport before the next. */
  const speak = (frames: Buffer[]) => async (call: FakeCall) => {
    const before = engine.audioBytes;
    for (const frame of frames) wacalls.speak(call, frame);
    await waitFor(() => engine.audioBytes - before >= frames.reduce((sum, frame) => sum + frame.length / 2, 0), "the caller frames");
  };
  const missing = async (callId: string) => (await eventsOf(app, callId)).filter((event) => event.kind === "caller_audio_missing");

  it("after over 10 s without received audio, records the event even though the conversation is receiving generated silence", async () => {
    const { callId } = await talked("wa-audio-nothing", 12_000);
    expect(engine.audioBytes).toBeGreaterThan(0);
    expect(await waitFor(async () => ((await missing(callId)).length > 0 ? missing(callId) : null), "the event")).toEqual([
      { kind: "caller_audio_missing", payload: { channel: "whatsapp", messages: 0, samples: 0, connectedSeconds: 12 } },
    ]);
  });

  it("after receiving only zero samples for over 10 s, records the event with the audio counts", async () => {
    const { callId } = await talked("wa-audio-zeros", 11_000, speak([Buffer.alloc(640), Buffer.alloc(640)]));
    expect(await waitFor(async () => ((await missing(callId)).length > 0 ? missing(callId) : null), "the event")).toEqual([
      { kind: "caller_audio_missing", payload: { channel: "whatsapp", messages: 2, samples: 640, connectedSeconds: 11 } },
    ]);
  });

  it("a single nonzero sample and no further audio for over 10 s suppresses the event", async () => {
    const one = Buffer.alloc(640);
    one.writeInt16LE(-1, 300);
    const { callId } = await talked("wa-audio-one-sample", 20_000, speak([Buffer.alloc(640), one]));
    await settled(callId);
    expect(await missing(callId)).toEqual([]);
  });

  it("no event for less than 10 s connected without audio", async () => {
    const { callId } = await talked("wa-audio-short", 9_980);
    await settled(callId);
    expect(await missing(callId)).toEqual([]);
  });

  it("if connected never arrives, records no event regardless of total call duration", async () => {
    const { organizationId, ring } = await connected("wa-audio-never-connected");
    const call = ring();
    const callId = await answeredCall(organizationId);
    time.advance(30_000);
    wacalls.hangUp(call);
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to close");
    await settled(callId);
    expect(await missing(callId)).toEqual([]);
  });

  it("no event during the unavailable prompt even after 10 s without caller audio, because it does not wait for speech", async () => {
    const { organizationId, ring } = await connected("wa-audio-unavailable");
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = now(), suspended_reason = 'DESA-591' where id = $1", [organizationId]));
    const call = ring();
    const [refused] = await waitFor(async () => {
      const rows = await callsOf(app, organizationId);
      return rows.length > 0 ? rows : null;
    }, "the refused call");
    await waitFor(() => callPaths(call).includes("POST accept"), "the call to be answered");
    wacalls.connectMedia(call);
    await pump(() => (call.leg?.received.length ?? 0) >= 1, "the first frame");
    time.advance(12_000);
    await pump(() => call.status === "ended", "the DELETE after the notice");
    await settled(refused?.id ?? "");
    expect(await missing(refused?.id ?? "")).toEqual([]);
  });
});

/** Allow time for an unexpected event to arrive because recording is asynchronous after the call leg is released. */
async function settled(callId: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(callId).not.toBe("");
}

// Monthly spending limit (R8, slice 7c). Use the same refusal path as a suspended organization, with
// `spend_cap_reached`, the cap in the event, and a panel notice. `spend-cap.db.test.ts` covers the other
// three entry points.
describe("monthly spending cap for WhatsApp calls", { timeout: 60_000 }, () => {
  /** An older organization call incurred spend in the test clock's current month. */
  async function spent(organizationId: string, microcents: number): Promise<void> {
    const at = new Date(harness.clock.now().getTime() - 3_600_000);
    await withSystem(app, async (q) => {
      const old = await q.one<{ id: string }>("insert into calls (organization_id, direction, channel, status, started_at, ended_at) values ($1, 'inbound', 'simulated', 'completed', $2, $2) returning id", [organizationId, at]);
      await q.exec("insert into usage_ledger (organization_id, call_id, engine, cost_cents, cost_microcents, at) values ($1, $2, 'simulated', round($3::numeric / 1000000)::int, $3, $4)", [organizationId, old?.id, microcents, at]);
    });
  }
  const capAt = (organizationId: string, cents: number) =>
    withSystem(app, (q) => q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents) values ($1, $2)", [organizationId, cents]));

  it("T1: without a cap, the agent answers even after high monthly spending", async () => {
    const free = await connected("wa-cap-none");
    await spent(free.organizationId, 9_000_000_000);
    const call = free.ring();
    await answeredCall(free.organizationId);
    expect(engine.configs).toHaveLength(1);
    wacalls.connectMedia(call);
  });

  it("T2: at the cap, answers only to play the unavailable prompt and disconnects without an engine, with event and notice; 1 microcent below the cap, the agent answers", async () => {
    const capped = await connected("wa-cap");
    await capAt(capped.organizationId, 100);
    await spent(capped.organizationId, 99_999_999);
    const first = capped.ring();
    await answeredCall(capped.organizationId);
    expect(engine.configs).toHaveLength(1);
    wacalls.connectMedia(first);

    await spent(capped.organizationId, 1);
    const call = capped.ring();
    const refused = await waitFor(async () => (await callsOf(app, capped.organizationId)).find((row) => row.status === "refused"), "the refused call");
    expect(refused).toMatchObject({ end_reason: "spend_cap_reached", agent_id: capped.agentId, from_e164: CALLER, to_e164: NUMBER });
    expect(await eventsOf(app, refused.id)).toEqual([{ kind: "call_refused", payload: { reason: "spend_cap_reached", capCents: 100, from: CALLER, to: NUMBER, channel: "whatsapp" } }]);
    await waitFor(() => call.status === "connected" || callPaths(call).includes("POST accept"), "the call to be answered");
    wacalls.connectMedia(call);
    await pump(() => call.status === "ended", "the DELETE after the notice");
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept", `DELETE ${call.id}`]);
    expect(engine.configs).toHaveLength(1);
    const notices = (await notificationsOf(app, capped.organizationId)).filter((notice) => notice.channel === "panel");
    expect(notices).toEqual([expect.objectContaining({ call_id: refused.id })]);
    expect(notices[0]?.body).toMatch(/monthly spending limit of US\$1\.00.*includes estimates/);
    expect(await callOf(app, refused.id)).toMatchObject({ status: "refused", end_reason: "spend_cap_reached", channel: "whatsapp", engine: null });
  });
  it("two cap refusals within 10 minutes produce one cap notice even after an earlier concurrency notice", async () => {
    // Verifier probe W1 from 2 (DESA-213). It fails if the notice uses generic `end_reason`, letting the
    // concurrency message suppress the cap notice (0 notices), or if notice deduplication has no window (2
    // notices).
    const capped = await connected("wa-cap-window");
    await capAt(capped.organizationId, 0);
    const before = new Date(harness.clock.now().getTime() - 60_000);
    await withSystem(app, async (q) => {
      const busy = await q.one<{ id: string }>(
        "insert into calls (organization_id, direction, channel, status, end_reason, started_at, ended_at) values ($1, 'inbound', 'whatsapp', 'refused', 'inbound_limit_reached', $2, $2) returning id",
        [capped.organizationId, before],
      );
      await q.exec("insert into notifications (organization_id, call_id, channel, target, body, created_at) values ($1, $2, 'panel', null, 'ocupado', $3)", [capped.organizationId, busy?.id, before]);
    });
    for (let n = 1; n <= 2; n += 1) {
      const call = capped.ring();
      await waitFor(async () => (await callsOf(app, capped.organizationId)).filter((row) => row.end_reason === "spend_cap_reached").length === n, `refusal ${n}`);
      await waitFor(() => call.status === "connected" || callPaths(call).includes("POST accept"), "the call to be answered");
      wacalls.connectMedia(call);
      await pump(() => call.status === "ended", "the DELETE after the notice");
    }
    const notices = (await notificationsOf(app, capped.organizationId)).filter((notice) => notice.channel === "panel" && /monthly spending limit/.test(notice.body));
    expect(notices).toHaveLength(1);
    expect(engine.configs).toHaveLength(0);
  });

  it("when suspended and at the cap, refuses with `organization_suspended` and sends no cap notice", async () => {
    // Verifier probe W2 from 2 (DESA-213) fails when the cap is checked before suspension.
    const capped = await connected("wa-cap-suspended");
    await capAt(capped.organizationId, 0);
    await withSystem(app, (q) => q.exec("update organizations set suspended_at = now(), suspended_reason = 'teste' where id = $1", [capped.organizationId]));
    const call = capped.ring();
    const refused = await waitFor(async () => (await callsOf(app, capped.organizationId)).find((row) => row.status === "refused"), "the refused call");
    await waitFor(() => call.status === "connected" || callPaths(call).includes("POST accept"), "the call to be answered");
    wacalls.connectMedia(call);
    await pump(() => call.status === "ended", "the DELETE after the notice");
    expect(refused.end_reason).toBe("organization_suspended");
    expect((await notificationsOf(app, capped.organizationId)).filter((notice) => notice.channel === "panel")).toEqual([]);
  });
});

describe("WhatsApp at voice process startup", { timeout: 60_000 }, () => {
  it("reports when an organization needs the service so the voice process listens to WaCalls from startup", async () => {
    await connected("wa-wanted");
    expect(await whatsappCallsWanted(app)).toBe(true);
  });
});

describe("WhatsApp call left by an earlier voice process", { timeout: 60_000 }, () => {
  it("on SSE reconnect, hangs up a call answered by an earlier voice process in WaCalls and leaves calls from this process and other owners alone", async () => {
    const { organizationId, ring } = await connected("wa-sobra");
    const session = wacalls.byName(wacallsSessionName(organizationId));
    if (!session) throw new Error("no WaCalls session");
    const own = ring();
    await answeredCall(organizationId);
    const leftover = wacalls.answeredBy(session, "deskvoice-call-00000000-0000-0000-0000-000000000000");
    const human = wacalls.answeredBy(session, "recepcao-no-navegador");

    await reconnect();
    await waitFor(() => leftover.status === "ended", "the leftover call ended");

    expect(callPaths(leftover)).toEqual([`DELETE ${leftover.id}`]);
    expect(callPaths(human)).toEqual([]);
    expect(callPaths(own).filter((path) => path.startsWith("DELETE"))).toEqual([]);
    expect(own.status).not.toBe("ended");
    wacalls.hangUp(human);
  });
});

describe("WhatsApp call that rang while the event stream was down", { timeout: 60_000 }, () => {
  const sessionOf = (organizationId: string) => {
    const session = wacalls.byName(wacallsSessionName(organizationId));
    if (!session) throw new Error("no WaCalls session");
    return session;
  };
  const leftover = (organizationId: string) => wacalls.answeredBy(sessionOf(organizationId), "deskvoice-call-00000000-0000-0000-0000-000000000000");

  it("answers it from the reconnect snapshot after SSE recovers, without answering on each change snapshot", async () => {
    const { organizationId } = await connected("wa-tocou");
    const quiet = wacalls.ringQuietly(sessionOf(organizationId), `${CALLER.slice(1)}@s.whatsapp.net`);

    // The orphan in the same snapshot proves it was read.
    const first = leftover(organizationId);
    wacalls.broadcastCallList();
    await waitFor(() => first.status === "ended", "the leftover call ended");
    expect(callPaths(quiet)).toEqual([]);

    await reconnect();
    await answeredCall(organizationId);
    expect(callPaths(quiet)).toEqual(["POST webrtc", "POST accept"]);
    expect(await callsOf(app, organizationId)).toMatchObject([{ from_e164: CALLER, status: "in_progress" }]);
  });

  it("a refused call keeps ringing and is not refused twice if it appears in the reconnect snapshot", async () => {
    const { organizationId, ring } = await connected("wa-tocou-recusada", { agent: "none" });
    const call = ring();
    await waitFor(async () => (await callsOf(app, organizationId))[0]?.status === "refused", "the refused call");

    const second = leftover(organizationId);
    await reconnect();
    await waitFor(() => second.status === "ended", "the leftover call ended");
    expect(await callsOf(app, organizationId)).toHaveLength(1);
    expect(callPaths(call)).toEqual([]);
  });
});

describe("WhatsApp call bypasses the keypad menu (IVR T9, #223)", { timeout: 60_000 }, () => {
  it("a carrier number in `ivr` does not change WhatsApp routing to the configured WhatsApp agent", async () => {
    const { organizationId, agentId, ring } = await connected("wa-ivr-number");
    const trunkId = await createTrunk(app, organizationId);
    const phoneNumberId = await createPhoneNumber(app, organizationId, trunkId, "+553133339090", agentId);
    const menuId = await createIvrMenu(app, organizationId, { options: [{ digit: "1", label: "Pessoa", action: "transfer", transferE164: "+5531977776666" }] });
    await answerByMenu(app, phoneNumberId, menuId);

    ring();
    const callId = await answeredCall(organizationId);
    expect(await callOf(app, callId)).toMatchObject({ channel: "whatsapp", agent_id: agentId, engine: "manual" });
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the agent to answer");
    expect((await kindsOf(app, callId)).filter((kind) => kind.startsWith("ivr_"))).toEqual([]);
    expect(engine.configs).toHaveLength(1);
  });
});

// Organization deletion (R8, slice 9b2). Callers always hear the message during and after deletion.
describe("WhatsApp calls for a deleted organization", { timeout: 60_000 }, () => {
  /** Record fake service requests in order, naming the call and session. */
  const sessionPaths = (sessionId: string, call: FakeCall): string[] =>
    wacalls.requests
      .filter((request) => request.path.split("/")[3] === sessionId)
      .map((request) => {
        const [, , , , kind, id, action] = request.path.split("/");
        if (kind === "calls") return `${request.method} ${action ?? (id === call.id ? "call" : id)}`;
        return `${request.method} ${kind ?? "session"}`;
      });

  it("F1: with the tombstone saved (suspended, deleting_at), records organization_suspended, plays the prompt, and hangs up", async () => {
    const deleting = await connected("wa-deleting");
    await withSystem(app, (q) =>
      q.exec("update organizations set suspended_at = now(), suspended_reason = 'teste da 9b2', deleting_at = now(), deleting_reason = 'teste da 9b2' where id = $1", [deleting.organizationId]),
    );
    // Clear the tombstone even on test failure, so voice from another file cannot act on it.
    onTestFinished(async () => void (await withSystem(app, (q) => q.exec("delete from organizations where id = $1", [deleting.organizationId]))));
    const call = deleting.ring();
    const [refused] = await waitFor(async () => {
      const rows = await callsOf(app, deleting.organizationId);
      return rows.length > 0 ? rows : null;
    }, "the refused call");
    expect(refused).toMatchObject({ status: "refused", end_reason: "organization_suspended" });
    await waitFor(() => callPaths(call).includes("POST accept"), "the call to be answered");
    wacalls.connectMedia(call);
    await pump(() => call.status === "ended", "the DELETE after the notice");
    expect(callPaths(call)).toEqual(["POST webrtc", "POST accept", `DELETE ${call.id}`]);
    expect(Buffer.concat(call.leg?.received ?? []).some((byte) => byte !== 0)).toBe(true);
    expect(engine.configs).toEqual([]);
  });

  it("F2: for a deleted organization, answers and plays the default-language prompt, hangs up, logs without a phone number, writes no calls row, and unpairs after playback", async () => {
    const gone = await connected("wa-deleted");
    const sessionId = wacalls.byName(wacallsSessionName(gone.organizationId))?.id ?? "";
    // Cascading deletion completed but the session remained active in WaCalls.
    await withSystem(app, (q) => q.exec("delete from organizations where id = $1", [gone.organizationId]));
    const before = await withSystem(app, (q) => q.one<{ n: number }>("select count(*)::int as n from calls"));

    const call = gone.ring();
    await waitFor(() => callPaths(call).includes("POST accept"), "the call to be answered");
    expect(call.owner).toMatch(/^deskvoice-call-[0-9a-f-]{36}$/);
    wacalls.connectMedia(call);
    await pump(() => call.status === "ended", "the DELETE after the notice");
    await waitFor(() => !wacalls.sessions.has(sessionId), "the session to be unpaired");

    // Play the full message in the default language before hang-up, and only then log out and delete the
    // session.
    const notice = await unavailableNotice("en");
    expect(Buffer.concat(call.leg?.received ?? []).length).toBeGreaterThanOrEqual(notice.length * 2 - 640);
    expect(sessionPaths(sessionId, call)).toEqual(["POST webrtc", "POST accept", "DELETE call", "POST logout", "DELETE session"]);
    expect(engine.configs).toEqual([]);

    // No new row in `calls`. The installation log contains neither the phone number nor the WaCalls ID.
    expect(await withSystem(app, (q) => q.one<{ n: number }>("select count(*)::int as n from calls"))).toEqual(before);
    const events = await withSystem(app, (q) =>
      q.many<{ organization_id: string | null; payload: Record<string, unknown>; text: string }>(
        "select organization_id, payload, payload::text as text from installation_events where kind = 'call_to_deleted_organization' and payload->>'organization_id' = $1",
        [gone.organizationId],
      ),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organization_id: null, payload: { organization_id: gone.organizationId, channel: "whatsapp" } });
    for (const forbidden of [CALLER.slice(1), CALLER.slice(3), NUMBER.slice(1), NUMBER.slice(3), sessionId, call.id]) expect(events[0]?.text).not.toContain(`"${forbidden}`);
    expect(events[0]?.text.replaceAll(gone.organizationId, "")).not.toMatch(/\d{8,}/);
  });
});
