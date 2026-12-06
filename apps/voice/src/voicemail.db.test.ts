import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordingPath, withSystem, type Clock } from "@deskvoice/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { notificationsOf, tasksOf } from "../../../packages/tools/test/helpers";
import { createOrganization, eventsOf, manualTransport, t0, type ManualTransport } from "./testing/db";
import { manualTime } from "./testing/helpers";
import { VOICEMAIL_SILENCE_MS, startVoicemailSession, voicemailNotice, voicemailPrompt, type VoicemailInput } from "./voicemail";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

// Queue the real embedded notice and beep as the session would.
const NOTICE_BYTES = (await voicemailNotice("pt-BR")).length + voicemailPrompt().length;
const NOTICE_MS = NOTICE_BYTES / 16;

/**
 * Transport plays the notice in real cadence (20 ms frames). `drained` resolves only after the test clock
 * advances past the queued duration.
 */
function playingTransport(time: ReturnType<typeof manualTime>): ManualTransport & { drained(): Promise<void>; played: Buffer[] } {
  const base = manualTransport();
  const played: Buffer[] = [];
  let playingUntil = 0;
  return Object.assign(base, {
    played,
    sendAudio(pcm: Buffer) {
      base.sentBytes += pcm.length;
      played.push(pcm);
      playingUntil = Math.max(playingUntil, time.now()) + pcm.length / 16;
    },
    drained: () =>
      new Promise<void>((resolve) => {
        const left = playingUntil - time.now();
        if (left <= 0) resolve();
        else time.schedule(resolve, left);
      }),
  });
}

/** A call created without an agent, as inbound does when routing to voicemail. */
async function ringing(organizationId: string): Promise<string> {
  const id = randomUUID();
  await withSystem(app, (q) =>
    q.exec("insert into calls (id, organization_id, direction, channel, from_e164, to_e164, status, started_at, voicemail) values ($1, $2, 'inbound', 'phone', $3, $4, 'ringing', $5, true)", [
      id,
      organizationId,
      "+5531999998888",
      "+553133334444",
      t0,
    ]),
  );
  return id;
}

const callOf = async (callId: string) =>
  withSystem(app, (q) => q.one<{ status: string; end_reason: string | null; answered_at: Date | null; ended_at: Date | null }>("select status, end_reason, answered_at, ended_at from calls where id = $1", [callId]));

/** Two channels of the recorder's WAV. Left is caller, right is agent, which here is the notice. */
function channelsOf(wav: Buffer): { caller: Int16Array; agent: Int16Array } {
  const data = wav.subarray(44);
  const frames = data.length / 4;
  const caller = new Int16Array(frames);
  const agent = new Int16Array(frames);
  for (let i = 0; i < frames; i += 1) {
    caller[i] = data.readInt16LE(i * 4);
    agent[i] = data.readInt16LE(i * 4 + 2);
  }
  return { caller, agent };
}

async function voicemail(label: string, options: Partial<Pick<VoicemailInput, "reason" | "maxSeconds">> & { dir?: string } = {}) {
  const organizationId = await createOrganization(app, label);
  const callId = await ringing(organizationId);
  const dir = options.dir ?? (await mkdtemp(path.join(tmpdir(), "deskvoice-voicemail-")));
  const time = manualTime();
  // Advance the call clock with the test clock so the recorder aligns both channels with playback.
  const clock: Clock = { now: () => new Date(t0.getTime() + time.now()) };
  const transport = playingTransport(time);
  const session = startVoicemailSession(
    { db: app, clock, recordingsDir: dir, schedule: time.schedule },
    { organizationId, callId, reason: options.reason ?? "no_agent", maxSeconds: options.maxSeconds ?? 60, language: "pt-BR", transport },
  );
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return {
    organizationId,
    callId,
    dir,
    time,
    transport,
    session,
    /** The notice is queued on transport and the file is already open. */
    noticeQueued: () => vi.waitFor(() => expect(transport.played).toHaveLength(1)),
    /** Advance to the end of the notice so the session sees that playback completed. */
    async noticePlays(): Promise<void> {
      time.advance(Math.max(0, NOTICE_MS - time.now()));
      await settle();
    },
    settle,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe("voicemail when an agent cannot answer", { timeout: 120_000 }, () => {
  it("plays the recorded prompt before recording and excludes caller speech during the prompt", async () => {
    const vm = await voicemail("voicemail-notice-first");
    await vm.noticeQueued();
    expect(vm.transport.played[0]?.length).toBe(NOTICE_BYTES);

    // The caller speaks over the notice for 3 seconds. That speech must not be recorded.
    vm.transport.callerAudio(3000, 8000);
    vm.time.advance(NOTICE_MS - 1);
    vm.transport.callerAudio(20, 8000);

    await vm.noticePlays();
    // After the notice, the caller records 1,2 seconds of voicemail, then silence ends it.
    vm.transport.callerAudio(1200, 8000);
    vm.time.advance(VOICEMAIL_SILENCE_MS);
    const outcome = await vm.session.done;

    expect(outcome).toMatchObject({ status: "completed", endReason: "voicemail", cause: "silence", left: true, recordedSeconds: 1.2 });
    const { caller, agent } = channelsOf(await readFile(recordingPath(vm.dir, vm.organizationId, vm.callId)));
    // Record only the 1,2 seconds after the notice, 9600 caller samples, with none during playback.
    expect(caller.filter((sample) => sample !== 0)).toHaveLength(1200 * 8);
    // The frame at the end of the notice spans the previous 20 ms. The call clock uses whole milliseconds.
    // Voicemail starts at that boundary, never earlier.
    const noticeFrames = NOTICE_MS * 8;
    const firstCallerFrame = (Math.floor(NOTICE_MS) - 20) * 8;
    expect(caller.subarray(0, firstCallerFrame).some((sample) => sample !== 0)).toBe(false);
    expect(caller[firstCallerFrame]).not.toBe(0);
    // Record the notice in the agent channel as proof of what the caller heard.
    expect(agent.subarray(0, noticeFrames).some((sample) => sample !== 0)).toBe(true);
    await vm.cleanup();
  });

  it("shows a dashboard notice and queues the summary as for any completed call", async () => {
    const vm = await voicemail("voicemail-notice-panel");
    await vm.noticeQueued();
    await vm.noticePlays();
    vm.transport.callerAudio(1500, 8000);
    vm.time.advance(VOICEMAIL_SILENCE_MS);
    await vm.session.done;

    expect(vm.transport.hangups).toBe(1);
    expect(await callOf(vm.callId)).toMatchObject({ status: "completed", end_reason: "voicemail", answered_at: expect.any(Date), ended_at: expect.any(Date) });
    const notices = await notificationsOf(app, vm.organizationId);
    expect(notices).toMatchObject([{ channel: "panel", call_id: vm.callId }]);
    expect(notices[0]?.body).toBe("New voicemail from +5531999998888 to +553133334444 (2 s). Listen in Calls.");
    const summary = (await tasksOf(app, vm.organizationId)).filter((task) => task.kind === "summarize_call");
    expect(summary).toMatchObject([{ call_id: vm.callId }]);

    const events = await eventsOf(app, vm.callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "voicemail_left", "call_ended", "task_queued", "task_queued", "recording_saved"]);
    expect(events[0]?.payload).toMatchObject({ voicemail: "no_agent", language: "pt-BR" });
    expect(events[1]?.payload).toMatchObject({ left: true, recorded: true, recordedSeconds: 1.5, reason: "no_agent", cause: "silence" });
    expect(events[2]?.payload).toMatchObject({ status: "completed", reason: "voicemail", costCents: 0 });
    expect(events[3]?.payload).toMatchObject({ kind: "summarize_call" });
    expect(events[4]?.payload).toMatchObject({ kind: "review_call" });
    // Voicemail closes with a fingerprint matching the file left on disk.
    const wav = await readFile(recordingPath(vm.dir, vm.organizationId, vm.callId));
    expect(events[5]?.payload).toEqual({ bytes: wav.length, sha256: createHash("sha256").update(wav).digest("hex") });
    await vm.cleanup();
  });

  it("measures the maximum voicemail duration from the end of the prompt", async () => {
    const vm = await voicemail("voicemail-max-after-notice", { maxSeconds: 5 });
    await vm.noticeQueued();
    // 5 seconds would elapse during the notice if counted from answer time.
    vm.time.advance(5000);
    await vm.settle();
    expect(vm.transport.hangups).toBe(0);
    await vm.noticePlays();
    // Send speech every second so only the cap ends the call.
    for (let second = 0; second < 4; second += 1) {
      vm.transport.callerAudio(100, 8000);
      vm.time.advance(1000);
    }
    vm.transport.callerAudio(100, 8000);
    vm.time.advance(999);
    await vm.settle();
    expect(vm.transport.hangups).toBe(0);

    vm.time.advance(1);
    const outcome = await vm.session.done;
    expect(outcome).toMatchObject({ cause: "max_duration", left: true });
    await vm.cleanup();
  });

  it("a caller hang-up during the prompt leaves no voicemail or file", async () => {
    const vm = await voicemail("voicemail-hangup-notice");
    await vm.noticeQueued();
    vm.transport.callerAudio(2000, 8000);
    vm.transport.callerHangup();
    const outcome = await vm.session.done;

    expect(outcome).toMatchObject({ status: "completed", cause: "caller_hangup", left: false, recordedSeconds: 0, file: null });
    expect(vm.transport.closes).toBe(1);
    await expect(readFile(recordingPath(vm.dir, vm.organizationId, vm.callId))).rejects.toThrow();
    expect((await notificationsOf(app, vm.organizationId))[0]?.body).toMatch(/left no message/);
    await vm.cleanup();
  });

  it("if the recorder cannot open, ends with a reason without playing the prompt or leaving the caller connected", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-voicemail-"));
    // Use a file in place of the recordings directory so the recorder has nowhere to write.
    const blocked = path.join(dir, "nao-e-pasta");
    await writeFile(blocked, "x");
    const vm = await voicemail("voicemail-broken-disk", { dir: blocked });
    const outcome = await vm.session.done;

    expect(outcome).toMatchObject({ status: "failed", endReason: "voicemail_failed", cause: "record_failed", left: false, file: null });
    expect(vm.transport.played).toEqual([]);
    expect(vm.transport.hangups).toBe(1);
    expect(await callOf(vm.callId)).toMatchObject({ status: "failed", end_reason: "voicemail_failed" });
    const events = await eventsOf(app, vm.callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "voicemail_failed", "call_ended", "task_queued", "task_queued"]);
    expect(events[1]?.payload).toMatchObject({ reason: "unavailable" });
    expect((await notificationsOf(app, vm.organizationId))[0]?.body).toMatch(/could not record the message/);
    await rm(dir, { recursive: true, force: true });
  });

  it("silence through the limit leaves no file and records that nobody spoke", async () => {
    const vm = await voicemail("voicemail-silent", { reason: "agent_disabled", maxSeconds: 30 });
    await vm.noticeQueued();
    await vm.noticePlays();
    vm.transport.callerAudio(2000);
    vm.time.advance(30_000);
    const outcome = await vm.session.done;

    expect(outcome).toMatchObject({ status: "completed", endReason: "voicemail", cause: "max_duration", left: false, file: null });
    const events = await eventsOf(app, vm.callId);
    expect(events[1]?.payload).toMatchObject({ left: false, recorded: false, file: null, reason: "agent_disabled" });
    // An erased file produces no fingerprint because there is nothing to verify.
    expect(events.map((event) => event.kind)).not.toContain("recording_saved");
    await expect(readFile(recordingPath(vm.dir, vm.organizationId, vm.callId))).rejects.toThrow();
    await vm.cleanup();
  });

  it("caller hang-up mid-voicemail retains speech after the prompt", async () => {
    const vm = await voicemail("voicemail-hangup");
    await vm.noticeQueued();
    await vm.noticePlays();
    vm.transport.callerAudio(900, 8000);
    vm.transport.callerHangup();
    const outcome = await vm.session.done;

    expect(outcome).toMatchObject({ status: "completed", endReason: "voicemail", cause: "caller_hangup", left: true });
    // The caller already hung up, so release telephony without waiting to play anything.
    expect(vm.transport.closes).toBe(1);
    expect(vm.transport.hangups).toBe(0);
    const { caller } = channelsOf(await readFile(recordingPath(vm.dir, vm.organizationId, vm.callId)));
    expect(caller.filter((sample) => sample !== 0)).toHaveLength(900 * 8);
    await vm.cleanup();
  });
});
