// Streaming transcription in the conversation (R12, slice 2, docs/specs/2026-11-14-transcricao-pura.md). Off
// keeps the normal call path. On sends audio to both components, gives transcripts to the silence guard, and
// adds usage to call cost. A transcription failure leaves the call active.
import { encryptSecret } from "@deskvoice/core";
import { transcriberConsentSetting, type SimulatedScript, type StreamingTranscriber, type StreamingTranscription } from "@deskvoice/voice-engine";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { putSetting } from "../../../packages/tools/test/helpers";
import { createSimulatedTranscriber, type SimulatedTranscriberOptions, type SimulatedTranscription, type SimulatedTranscriptScript } from "../../../packages/voice-engine/src/transcribers/simulated";
import { startCallSession, transcriberKeySetting, type CallSession } from "./call-session";
import {
  callOf,
  createAgent,
  createCall,
  createOrganization,
  eventsOf,
  kindsOf,
  ledgerOf,
  manualEngine,
  manualTransport,
  pricedSimulatedEngine,
  secretKey,
  sessionHarness,
  setHandoffTargets,
  type AgentOptions,
  type ManualEngine,
  type ManualTransport,
  type SessionHarness,
} from "./testing/db";
import { waitFor } from "./testing/helpers";
import type { TransferOptions, TransferOutcome } from "./transport";
import { AFTER_WORDS_MS } from "./silence-guard";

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

interface Scene {
  organizationId: string;
  agentId: string;
  callId: string;
  transport: ManualTransport;
  harness: SessionHarness;
  start(transcriberId?: string): CallSession;
}

async function scene(label: string, agent: AgentOptions, options: { manual?: ManualEngine; transcribers?: StreamingTranscriber[] } = {}): Promise<Scene> {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, agent);
  await harness?.approvals.close();
  const made = await sessionHarness(app, options.manual ? [options.manual.engine] : [pricedSimulatedEngine(60)]);
  harness = made;
  if (options.transcribers) made.deps.transcribers = new Map(options.transcribers.map((piece) => [piece.id, piece]));
  const callId = await createCall(app, organizationId, agentId, made.clock.now());
  const transport = manualTransport();
  const start = (transcriberId?: string): CallSession => startCallSession(made.deps, { organizationId, callId, agentId, transport, ...(transcriberId !== undefined && { transcriberId }) });
  return { organizationId, agentId, callId, transport, harness: made, start };
}

/** The fake transcriber records opened sessions and the amount of audio the engine already received for each chunk. */
function watchedTranscriber(options: SimulatedTranscriberOptions & { centsPerMinute?: number; id?: string; keyless?: boolean } = {}) {
  const sessions: SimulatedTranscription[] = [];
  const base = createSimulatedTranscriber({ ...options, onSession: (session) => sessions.push(session) });
  const connects: Array<{ config: { language: string; vocabulary: readonly string[] }; apiKey: string }> = [];
  const transcriber: StreamingTranscriber = {
    ...base,
    id: options.id ?? base.id,
    keyless: options.keyless ?? base.keyless,
    pricing: options.centsPerMinute === undefined ? base.pricing : { centsPerMinute: options.centsPerMinute, checkedOn: "2030-05-10", source: "teste" },
    async connect(config, apiKey) {
      connects.push({ config, apiKey });
      return base.connect(config, apiKey);
    },
  };
  return { transcriber, sessions, connects };
}

/** The test controls the transcription component and emits its events. */
function manualTranscriber(centsPerMinute: number) {
  const handlers = new Map<string, Array<(...args: never[]) => void>>();
  const emit = (event: string, ...args: unknown[]): void => {
    for (const handler of handlers.get(event) ?? []) (handler as (...values: unknown[]) => void)(...args);
  };
  let opened = 0;
  const transcriber: StreamingTranscriber = {
    ...createSimulatedTranscriber(),
    pricing: { centsPerMinute, checkedOn: "2030-05-10", source: "teste" },
    async connect() {
      opened++;
      return {
        on: (event, handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler as (...args: never[]) => void]),
        sendAudio: () => undefined,
        close: async () => undefined,
      };
    },
  };
  return { transcriber, emit, opened: () => opened };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const answered = async (callId: string): Promise<void> => void (await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered"));
/** The component opens after the engine without blocking it. Wait for it before sending audio. */
async function opened(sessions: SimulatedTranscription[]): Promise<SimulatedTranscription> {
  await waitFor(() => sessions.length === 1, "the transcriber to open");
  await tick();
  const session = sessions[0];
  if (!session) throw new Error("no transcriber session");
  return session;
}

describe("uses the usual call path without a selected transcriber", { timeout: 120_000 }, () => {
  // The complete call script: greeting, transcribed caller speech, reply, and hang-up.
  const script: SimulatedScript = [{ expectUserAudio: 200, text: "Quero marcar uma consulta." }, { say: "Claro, para quando?" }, { end: true }];

  async function run(label: string, transcribers?: StreamingTranscriber[]) {
    const made = await scene(label, { script, greeting: "Bom dia." }, { transcribers });
    const session = made.start();
    await answered(made.callId);
    made.transport.callerAudio(200);
    const outcome = await session.done;
    const events = (await eventsOf(app, made.callId)).map(({ kind, payload }) => ({ kind, payload: kind === "call_started" ? { ...payload, agentId: "<agent>" } : kind === "task_queued" ? { ...payload, taskId: "<task>" } : payload }));
    // Only the call, agent, and task IDs differ between scenarios.
    const call = { ...(await callOf(app, made.callId)), agent_id: "<agent>" };
    const logs = made.harness.logs.map(({ fields, ...entry }) => ({ ...entry, fields: { ...fields, callId: "<call>" } }));
    return { outcome, events, ledger: (await ledgerOf(app, made.callId)).map((row) => ({ ...row, agent_id: "<agent>" })), call, sentBytes: made.transport.sentBytes, logs };
  }

  it("with components installed but none requested, keeps event order, cost, and audio and opens no component", async () => {
    const before = await run("transcriber-off-none");
    const { transcriber, connects } = watchedTranscriber({ centsPerMinute: 100 });
    const after = await run("transcriber-off-installed", [transcriber]);

    expect(connects).toEqual([]);
    expect(after.outcome).toEqual(before.outcome);
    expect(after.events).toEqual(before.events);
    expect(after.ledger).toEqual(before.ledger);
    expect(after.call).toEqual(before.call);
    expect(after.sentBytes).toBe(before.sentBytes);
    expect(after.logs).toEqual(before.logs);
    expect(before.events.map((event) => event.kind)).not.toContain("transcriber_failed");
    expect(after.logs.filter((entry) => JSON.stringify(entry).includes("transcriber"))).toEqual([]);
    expect(before.ledger.map((row) => row.engine)).toEqual(["simulated"]);
  });
});

describe("with the simulated transcriber", { timeout: 120_000 }, () => {
  it("sends each caller audio chunk to the engine first and then to the component configured with the agent's language and vocabulary", async () => {
    const manual = manualEngine({ keyless: true });
    const { transcriber, sessions, connects } = watchedTranscriber({ script: [], keyless: true });
    const { callId, transport, start } = await scene("transcriber-both", { engine: "manual", vocabulary: ["Ana Ribeiro", "ARCANEX Voice"] }, { manual, transcribers: [transcriber] });
    const session = start("simulated");
    await answered(callId);
    const stream = await opened(sessions);
    expect(connects).toEqual([{ config: { language: "pt-BR", vocabulary: ["Ana Ribeiro", "ARCANEX Voice"] }, apiKey: "" }]);

    // The engine gets each chunk before the transcription component and never waits for it.
    const engineBytesAtPiece: number[] = [];
    const send = stream.sendAudio.bind(stream);
    stream.sendAudio = (pcm) => {
      engineBytesAtPiece.push(manual.audioBytes);
      send(pcm);
    };
    transport.callerAudio(100);
    expect(manual.audioBytes).toBe(5 * 320);
    expect(stream.audioBytes).toBe(5 * 320);
    expect(engineBytesAtPiece).toEqual([320, 640, 960, 1280, 1600]);

    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    // The component closes with the call so neither stream remains open.
    transport.callerAudio(20);
    expect(stream.audioBytes).toBe(5 * 320);
  });

  it("answers and sends audio to the engine without waiting for a silent transcription component to open", async () => {
    const manual = manualEngine({ keyless: true });
    const hanging: StreamingTranscriber = { ...createSimulatedTranscriber(), connect: () => new Promise<StreamingTranscription>(() => undefined) };
    const { callId, transport, start } = await scene("transcriber-hangs", { engine: "manual" }, { manual, transcribers: [hanging] });
    const session = start("simulated");
    await answered(callId);
    // The recording notice is recorded immediately after answer, with no guaranteed order relative to
    // reading. Wait for it before comparing the full list.
    await waitFor(async () => (await kindsOf(app, callId)).includes("recording_notice"), "the recording notice");
    expect(await kindsOf(app, callId)).toEqual(["call_started", "call_answered", "recording_notice"]);
    transport.callerAudio(100);
    expect(manual.audioBytes).toBe(5 * 320);

    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });

  it("counts each partial transcript with new text as speech for the silence guard even when the engine is quiet", async () => {
    const manual = manualEngine({ keyless: true });
    const script: SimulatedTranscriptScript = [
      { afterAudioMs: 20, text: "quero" },
      { afterAudioMs: 40, text: "quero marcar" },
      // Duplicate text does not count as new speech or restart the timer.
      { afterAudioMs: 60, text: "quero marcar" },
    ];
    const { transcriber, sessions } = watchedTranscriber({ script });
    const { callId, transport, start, harness } = await scene("transcriber-words", { engine: "manual" }, { manual, transcribers: [transcriber] });
    const session = start("simulated");
    await answered(callId);
    await opened(sessions);

    // The test engine never emits `callerActivity`. Only the transcription component can send that signal.
    transport.callerAudio(20);
    await waitFor(() => harness.timers.held().includes(AFTER_WORDS_MS), "the guard to arm on the first piece");
    harness.clock.advance(1000);
    transport.callerAudio(20);
    await tick();
    await tick();
    harness.clock.advance(700);
    transport.callerAudio(20);
    await tick();
    await tick();
    expect(harness.timers.held().filter((delay) => delay === AFTER_WORDS_MS)).toHaveLength(1);
    harness.clock.advance(AFTER_WORDS_MS);
    expect(harness.timers.fire(AFTER_WORDS_MS)).toBe(1);
    expect(manual.callerTurnsClosed).toBe(1);

    // Measure the timeout from the second segment containing new text, excluding the first segment and
    // duplicate third one.
    await waitFor(async () => (await kindsOf(app, callId)).includes("caller_unanswered"), "the guard to act");
    const acted = (await eventsOf(app, callId)).filter((event) => event.kind === "caller_unanswered");
    expect(acted.map((event) => event.payload)).toEqual([{ action: "turn_closed", waitedMs: 700 + AFTER_WORDS_MS, words: true }]);

    transport.callerHangup();
    await session.done;
  });

  it("records component usage in call cost and a separate ledger entry and counts it toward the cap", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const piece = manualTranscriber(60);
    const { agentId, callId, start, harness } = await scene("transcriber-cost", { engine: "manual", costCeilingCents: 150 }, { manual, transcribers: [piece.transcriber] });
    const session = start("simulated");
    await answered(callId);
    await waitFor(() => piece.opened() === 1, "the transcriber to open");
    await tick();

    // 60 s de motor a 100 centavos por minuto: 100 centavos, abaixo do teto.
    manual.emit("usage", { seconds: 60 });
    await waitFor(async () => (await callOf(app, callId)).cost_cents === 100, "the engine cost");
    expect(manual.said).toEqual([]);
    // 60 seconds from the component at 60 cents per minute combines with engine cost to exceed the cap.
    piece.emit("usage", { seconds: 60 });
    await waitFor(async () => (await kindsOf(app, callId)).includes("cost_ceiling_reached"), "the ceiling event");
    expect(manual.said).toEqual([expect.stringContaining("encerrar esta ligação")]);
    expect(harness.timers.fire(6000)).toBe(1);

    expect(await session.done).toEqual({ status: "completed", endReason: "cost_ceiling", costCents: 160 });
    expect((await eventsOf(app, callId)).find((event) => event.kind === "cost_ceiling_reached")?.payload).toEqual({ costCents: 160, ceilingCents: 150 });
    expect(await ledgerOf(app, callId)).toEqual([
      { engine: "transcriber:simulated", agent_id: agentId, seconds: 60, input_tokens: 0, output_tokens: 0, cost_cents: 60 },
      { engine: "manual", agent_id: agentId, seconds: 60, input_tokens: 0, output_tokens: 0, cost_cents: 100 },
    ]);
    expect((await callOf(app, callId)).cost_cents).toBe(160);
    // Use the engine's duration as the call duration. The transcription component processed the same audio
    // without adding time.
    expect((await eventsOf(app, callId)).find((event) => event.kind === "call_ended")?.payload).toMatchObject({ costCents: 160, seconds: 60 });
  });
});

describe("transcription component failure", { timeout: 120_000 }, () => {
  it("when transcription refuses to open, records transcriber_failed with the code and no provider message and continues without the component", async () => {
    const manual = manualEngine({ keyless: true });
    const { transcriber } = watchedTranscriber({ refuse: "rejected" });
    const { callId, transport, start, harness } = await scene("transcriber-refused", { engine: "manual" }, { manual, transcribers: [transcriber] });
    const session = start("simulated");
    await waitFor(async () => (await kindsOf(app, callId)).includes("transcriber_failed"), "the failure to be recorded");

    const failed = (await eventsOf(app, callId)).filter((event) => event.kind === "transcriber_failed");
    expect(failed.map((event) => event.payload)).toEqual([{ transcriber: "simulated", reason: "rejected" }]);
    // Provider text stays in operator logs only.
    expect(harness.logs).toContainEqual(expect.objectContaining({ level: "error", fields: expect.objectContaining({ transcriber: "simulated", reason: "rejected", error: expect.stringContaining("refused to open") }) }));

    expect((await callOf(app, callId)).status).toBe("in_progress");
    transport.callerAudio(100);
    expect(manual.audioBytes).toBe(5 * 320);
    manual.emit("transcript", { speaker: "agent", text: "Sigo aqui." });
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    expect(await kindsOf(app, callId)).toEqual(["call_started", "call_answered", "recording_notice", "transcriber_failed", "transcript_agent", "call_ended", "task_queued", "task_queued"]);
  });

  it("records transcriber_failed with `unreachable` on a component timeout and continues the call", async () => {
    const manual = manualEngine({ keyless: true });
    const hanging: StreamingTranscriber = { ...createSimulatedTranscriber(), connect: () => new Promise<StreamingTranscription>(() => undefined) };
    const { callId, transport, start, harness } = await scene("transcriber-timeout", { engine: "manual" }, { manual, transcribers: [hanging] });
    const session = start("simulated");
    await answered(callId);
    await waitFor(() => harness.timers.held().includes(15_000), "the transcriber deadline");
    expect(harness.timers.fire(15_000)).toBe(1);
    await waitFor(async () => (await kindsOf(app, callId)).includes("transcriber_failed"), "the failure to be recorded");
    expect((await eventsOf(app, callId)).find((event) => event.kind === "transcriber_failed")?.payload).toEqual({ transcriber: "simulated", reason: "unreachable" });
    expect((await callOf(app, callId)).status).toBe("in_progress");
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });

  it("a component requiring a missing key records `rejected` and stays closed; with an encrypted key it receives the plaintext when opened", async () => {
    const manual = manualEngine({ keyless: true });
    const { transcriber, connects } = watchedTranscriber({ script: [], keyless: false, id: "keyed" });
    const first = await scene("transcriber-no-key", { engine: "manual" }, { manual, transcribers: [transcriber] });
    const without = first.start("keyed");
    await waitFor(async () => (await kindsOf(app, first.callId)).includes("transcriber_failed"), "the failure to be recorded");
    expect((await eventsOf(app, first.callId)).find((event) => event.kind === "transcriber_failed")?.payload).toEqual({ transcriber: "keyed", reason: "rejected" });
    expect(connects).toEqual([]);
    first.transport.callerHangup();
    await without.done;

    const second = await scene("transcriber-key", { engine: "manual" }, { manual: manualEngine({ keyless: true }), transcribers: [transcriber] });
    await putSetting(app, second.organizationId, transcriberKeySetting("keyed"), encryptSecret("chave-da-peca-inventada", secretKey));
    const withKey = second.start("keyed");
    await waitFor(() => connects.length === 1, "the transcriber to open");
    expect(connects[0]?.apiKey).toBe("chave-da-peca-inventada");
    second.transport.callerHangup();
    await withKey.done;
    expect(await kindsOf(app, second.callId)).not.toContain("transcriber_failed");
  });

  it("an external component without confirmation under 9.1 records `unconfirmed`, sends nothing to the provider, and keeps the call active; with confirmation it opens", async () => {
    const { transcriber: base, connects } = watchedTranscriber({ script: [], id: "outside" });
    const transcriber: StreamingTranscriber = { ...base, processingLocation: { kind: "undeclared" } };
    const first = await scene("transcriber-unconfirmed", { engine: "manual" }, { manual: manualEngine({ keyless: true }), transcribers: [transcriber] });
    const without = first.start("outside");
    await waitFor(async () => (await kindsOf(app, first.callId)).includes("transcriber_failed"), "the failure to be recorded");
    expect((await eventsOf(app, first.callId)).find((event) => event.kind === "transcriber_failed")?.payload).toEqual({ transcriber: "outside", reason: "unconfirmed" });
    expect(connects).toEqual([]);
    await waitFor(async () => (await callOf(app, first.callId)).status === "in_progress", "the call to go on with the engine");
    first.transport.callerHangup();
    expect(await without.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    expect(connects).toEqual([]);

    const second = await scene("transcriber-confirmed", { engine: "manual" }, { manual: manualEngine({ keyless: true }), transcribers: [transcriber] });
    await putSetting(app, second.organizationId, transcriberConsentSetting("outside"), { userId: "alguém", confirmedAt: "2026-11-26T12:00:00.000Z" }, false);
    const withConsent = second.start("outside");
    await waitFor(() => connects.length === 1, "the transcriber to open");
    second.transport.callerHangup();
    await withConsent.done;
    expect(await kindsOf(app, second.callId)).not.toContain("transcriber_failed");
  });

  it("mid-call component close records transcriber_failed with `closed`, stops its audio, and continues the engine call", async () => {
    const manual = manualEngine({ keyless: true });
    const { transcriber, sessions } = watchedTranscriber({ script: [{ afterAudioMs: 40, fail: "o serviço caiu (código 1006)" }] });
    const { callId, transport, start } = await scene("transcriber-drops", { engine: "manual" }, { manual, transcribers: [transcriber] });
    const session = start("simulated");
    await answered(callId);
    const stream = await opened(sessions);
    let sends = 0;
    const send = stream.sendAudio.bind(stream);
    stream.sendAudio = (pcm) => {
      sends++;
      send(pcm);
    };
    transport.callerAudio(40);
    await waitFor(async () => (await kindsOf(app, callId)).includes("transcriber_failed"), "the failure to be recorded");
    const events = await eventsOf(app, callId);
    expect(events.find((event) => event.kind === "transcriber_failed")?.payload).toEqual({ transcriber: "simulated", reason: "closed" });
    expect(JSON.stringify(events)).not.toContain("1006");

    transport.callerAudio(100);
    expect(manual.audioBytes).toBe(7 * 320);
    expect(stream.audioBytes).toBe(2 * 320);
    // After the component fails, the call stops sending audio to it.
    expect(sends).toBe(2);
    expect((await callOf(app, callId)).status).toBe("in_progress");
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });
});

/**
 * Test-controlled transcription with one session per connection. Count opens, observed audio, and closes.
 * `gates[n]` blocks opening connection `n` until released. `usageOnClose` is the closing usage report a real
 * service would deliver.
 */
function handTranscriber(options: { gates?: Array<Promise<unknown> | undefined>; usageOnClose?: number } = {}) {
  const sessions: Array<{ config: { language: string; vocabulary: readonly string[] }; audioBytes: number; closed: number; emit(event: string, ...args: unknown[]): void }> = [];
  const transcriber: StreamingTranscriber = {
    ...createSimulatedTranscriber(),
    pricing: { centsPerMinute: 60, checkedOn: "2030-05-10", source: "teste" },
    async connect(config) {
      const handlers = new Map<string, Array<(...args: never[]) => void>>();
      const opened = {
        config,
        audioBytes: 0,
        closed: 0,
        emit(event: string, ...args: unknown[]): void {
          for (const handler of handlers.get(event) ?? []) (handler as (...values: unknown[]) => void)(...args);
        },
      };
      const gate = options.gates?.[sessions.length];
      sessions.push(opened);
      if (gate) await gate;
      const session: StreamingTranscription = {
        on: (event, handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler as (...args: never[]) => void]),
        sendAudio: (pcm) => void (opened.audioBytes += pcm.length),
        close: async () => {
          opened.closed += 1;
          if (options.usageOnClose !== undefined) opened.emit("usage", { seconds: options.usageOnClose });
          opened.emit("closed", "client");
        },
      };
      return session;
    },
  };
  return { transcriber, sessions };
}

const handoff = { id: "t1", name: "transfer_to_agent", args: { agent: "Agendamento", reason: "agenda", summary: "Quer marcar." } };

/** Two agents with test engines. The first hands off to the second, and the call requests transcription for both segments. */
async function pair(label: string, agents: { first?: AgentOptions; second?: AgentOptions }, transcribers: Map<string, StreamingTranscriber>) {
  const first = manualEngine({ id: "first", keyless: true });
  const second = manualEngine({ id: "second", keyless: true });
  const organizationId = await createOrganization(app, label);
  const recepcao = await createAgent(app, organizationId, { name: "Recepção", engine: "first", ...agents.first });
  const agenda = await createAgent(app, organizationId, { name: "Agendamento", engine: "second", ...agents.second });
  await setHandoffTargets(app, recepcao, [agenda]);
  await harness?.approvals.close();
  const made = await sessionHarness(app, [first.engine, second.engine]);
  harness = made;
  made.deps.transcribers = transcribers;
  const callId = await createCall(app, organizationId, recepcao, made.clock.now());
  const transport = manualTransport();
  const session = startCallSession(made.deps, { organizationId, callId, agentId: recepcao, transport, transcriberId: "simulated" });
  await answered(callId);
  const handOff = async (): Promise<void> => {
    first.emit("toolCall", handoff);
    await waitFor(async () => (await kindsOf(app, callId)).includes("agent_handoff"), "the handoff");
    await waitFor(async () => (await eventsOf(app, callId)).some((event) => event.kind === "tool_result"), "the handoff to finish");
  };
  return { callId, transport, session, first, second, ids: { recepcao, agenda }, harness: made, handOff };
}

const ledgerRows = async (callId: string, engine: string) => (await ledgerOf(app, callId)).filter((row) => row.engine === engine);

describe("each segment owns its transcription component across agent handoffs (design #198)", { timeout: 120_000 }, () => {
  it("with the same component and settings, handoff keeps the connection and attributes subsequent usage to the new agent_id", async () => {
    const piece = handTranscriber();
    const { callId, transport, session, ids, handOff } = await pair("piece-same", {}, new Map([["simulated", piece.transcriber]]));
    await waitFor(() => piece.sessions.length === 1, "the piece to open");
    await tick();
    const [only] = piece.sessions;
    if (!only) throw new Error("no piece");
    transport.callerAudio(20);
    only.emit("usage", { seconds: 60 });
    await waitFor(async () => (await ledgerRows(callId, "transcriber:simulated")).length === 1, "the first piece usage");

    await handOff();
    expect(piece.sessions).toHaveLength(1);
    expect(only.closed).toBe(0);
    const before = only.audioBytes;
    transport.callerAudio(20);
    expect(only.audioBytes).toBeGreaterThan(before);
    only.emit("usage", { seconds: 30 });
    await waitFor(async () => (await ledgerRows(callId, "transcriber:simulated")).length === 2, "the piece usage after the handoff");
    // The test clock gives both measurements the same time. Order by seconds, greatest first.
    expect((await ledgerRows(callId, "transcriber:simulated")).map((row) => ({ agent: row.agent_id, seconds: row.seconds, cents: row.cost_cents })).sort((x, y) => y.seconds - x.seconds)).toEqual([
      { agent: ids.recepcao, seconds: 60, cents: 60 },
      { agent: ids.agenda, seconds: 30, cents: 30 },
    ]);
    transport.callerHangup();
    await session.done;
    expect(only.closed).toBe(1);
    // Call cost sums engine and transcription charges across segments.
    expect((await callOf(app, callId)).cost_cents).toBe(90);
  });

  it("handoff to an agent with no component closes the old one, attributes its last usage to the old segment, and stops sending audio to it", async () => {
    const piece = handTranscriber({ usageOnClose: 12 });
    // Through slice 4, `transcriberId` is the only input and applies to all segments. Simulate a new agent
    // without a component by hiding it after segment one. This follows the path without a transcription
    // choice for the second segment.
    let lookups = 0;
    const installed = new Map([["simulated", piece.transcriber]]);
    const onlyFirst = new Map(installed);
    onlyFirst.get = (id: string) => (lookups++ === 0 ? installed.get(id) : undefined);
    const { callId, transport, session, ids, handOff } = await pair("piece-none", {}, onlyFirst);
    await waitFor(() => piece.sessions.length === 1, "the piece to open");
    await tick();
    const [old] = piece.sessions;
    if (!old) throw new Error("no piece");
    transport.callerAudio(20);
    const heard = old.audioBytes;
    expect(heard).toBeGreaterThan(0);

    await handOff();
    expect(lookups).toBe(2);
    expect(old.closed).toBe(1);
    expect(piece.sessions).toHaveLength(1);
    transport.callerAudio(100);
    expect(old.audioBytes).toBe(heard);
    // Ignore anything emitted by the old transcription component.
    old.emit("closed", "server_gone");
    await tick();
    await waitFor(async () => (await ledgerRows(callId, "transcriber:simulated")).length === 1, "the last piece usage");
    expect((await ledgerRows(callId, "transcriber:simulated")).map((row) => ({ agent: row.agent_id, seconds: row.seconds }))).toEqual([{ agent: ids.recepcao, seconds: 12 }]);
    transport.callerHangup();
    await session.done;
    expect(await kindsOf(app, callId)).not.toContain("transcriber_failed");
    expect(old.closed).toBe(1);
  });

  it("handoff completes before a different component is ready, sends it audio once open, and immediately closes it if opening finishes after hang-up", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const piece = handTranscriber({ gates: [undefined, gate] });
    // The new agent's vocabulary changes, so opening differs and transcription uses a new connection.
    const { callId, transport, session, ids, handOff } = await pair("piece-other", { second: { vocabulary: ["Dra. Lima"] } }, new Map([["simulated", piece.transcriber]]));
    await waitFor(() => piece.sessions.length === 1, "the first piece to open");
    await tick();
    await handOff();
    expect(await (await eventsOf(app, callId)).find((event) => event.kind === "tool_result")?.payload).toMatchObject({ ok: true });
    const [old, next] = piece.sessions;
    if (!old || !next) throw new Error("the second piece did not start opening");
    expect(next.config.vocabulary).toEqual(["Dra. Lima"]);
    expect(old.closed).toBe(1);
    transport.callerAudio(20);
    expect(next.audioBytes).toBe(0);
    release();
    await tick();
    await tick();
    transport.callerAudio(20);
    expect(next.audioBytes).toBeGreaterThan(0);
    next.emit("usage", { seconds: 60 });
    await waitFor(async () => (await ledgerRows(callId, "transcriber:simulated")).length === 1, "the new piece usage");
    expect((await ledgerRows(callId, "transcriber:simulated"))[0]?.agent_id).toBe(ids.agenda);
    transport.callerHangup();
    await session.done;
    expect(next.closed).toBe(1);

    // The new component opens after hang-up and closes immediately without writing timeline events.
    let late: () => void = () => undefined;
    const lateGate = new Promise<void>((resolve) => (late = resolve));
    const slow = handTranscriber({ gates: [undefined, lateGate] });
    const after = await pair("piece-after-end", { second: { vocabulary: ["Dra. Lima"] } }, new Map([["simulated", slow.transcriber]]));
    await waitFor(() => slow.sessions.length === 1, "the first piece to open");
    await tick();
    await after.handOff();
    after.transport.callerHangup();
    await after.session.done;
    const pending = slow.sessions[1];
    if (!pending) throw new Error("the second piece did not start opening");
    expect(pending.closed).toBe(0);
    late();
    await waitFor(() => pending.closed === 1, "the late piece to be closed");
    expect(pending.audioBytes).toBe(0);
    expect(await kindsOf(app, after.callId)).not.toContain("transcriber_failed");
  });

  it("after handoff, new text from the component arms the new agent's guard", async () => {
    const piece = handTranscriber();
    const { callId, transport, session, first, second, ids, harness: h, handOff } = await pair("piece-guard", {}, new Map([["simulated", piece.transcriber]]));
    await waitFor(() => piece.sessions.length === 1, "the piece to open");
    await tick();
    await handOff();
    const [only] = piece.sessions;
    if (!only) throw new Error("no piece");
    const armed = h.timers.held().filter((delay) => delay === AFTER_WORDS_MS).length;
    transport.callerAudio(20);
    only.emit("piece", { text: "quero marcar", final: false, alternatives: [] });
    expect(h.timers.held().filter((delay) => delay === AFTER_WORDS_MS)).toHaveLength(armed + 1);
    h.clock.advance(AFTER_WORDS_MS);
    expect(h.timers.fire(AFTER_WORDS_MS)).toBe(1);
    expect(second.callerTurnsClosed).toBe(1);
    expect(first.callerTurnsClosed).toBe(0);
    await waitFor(async () => (await kindsOf(app, callId)).includes("caller_unanswered"), "the guard to act");
    // The component fails after handoff. `transcriber_failed` identifies the current segment's agent, as
    // `transcript_agent` does.
    only.emit("closed", "server_gone");
    await waitFor(async () => (await kindsOf(app, callId)).includes("transcriber_failed"), "the failure to be recorded");
    expect((await eventsOf(app, callId)).find((event) => event.kind === "transcriber_failed")?.payload).toEqual({ transcriber: "simulated", reason: "closed", agentId: ids.agenda });
    const heard = only.audioBytes;
    transport.callerAudio(20);
    expect(only.audioBytes).toBe(heard);
    transport.callerHangup();
    await session.done;
  });
});

/** Transport for a channel that returns. Keep transfer pending until the test reports how it ended (as in `transfer-return.db.test.ts`). */
function returningTransport() {
  const base = manualTransport();
  let pending: ((outcome: TransferOutcome) => void) | undefined;
  const transfers: string[] = [];
  const transport = Object.assign(base, {
    canReturnFromTransfer: true,
    async transfer(to: string, options?: TransferOptions): Promise<TransferOutcome | void> {
      transport.transferredTo = to;
      transfers.push(to);
      if (!options?.returnIfUnanswered) return;
      return new Promise<TransferOutcome>((resolve) => (pending = resolve));
    },
    endTransfer(outcome: TransferOutcome) {
      pending?.(outcome);
      pending = undefined;
    },
  });
  return { transport, transfers };
}

describe("transcription component during transfer with return (Vapi · slice 5a)", { timeout: 120_000 }, () => {
  it("closes the component with the engine at dial time, keeps ringing audio out, and opens a new component in the return segment", async () => {
    const piece = handTranscriber({ usageOnClose: 9 });
    const manual = manualEngine({ keyless: true });
    const organizationId = await createOrganization(app, "piece-transfer-return");
    const agentId = await createAgent(app, organizationId, { engine: "manual", greeting: "Bom dia.", transferTo: "+5531988887777", tools: ["transfer_to_human"] });
    await harness?.approvals.close();
    const made = await sessionHarness(app, [manual.engine]);
    harness = made;
    made.deps.transcribers = new Map([["simulated", piece.transcriber]]);
    const callId = await createCall(app, organizationId, agentId, made.clock.now());
    const { transport, transfers } = returningTransport();
    const session = startCallSession(made.deps, { organizationId, callId, agentId, transport, transcriberId: "simulated" });
    await answered(callId);
    await waitFor(() => piece.sessions.length === 1, "the piece to open");
    await tick();
    const [first] = piece.sessions;
    if (!first) throw new Error("no piece");
    transport.callerAudio(20);
    const heard = first.audioBytes;
    expect(heard).toBeGreaterThan(0);

    manual.emit("toolCall", { id: "t-transfer", name: "transfer_to_human", args: { reason: "financeiro", summary: "Segunda via." } });
    await waitFor(() => transfers.length === 1, "the transfer to be dialed");
    expect(manual.closed).toBe(1);
    expect(first.closed).toBe(1);
    await waitFor(async () => (await ledgerRows(callId, "transcriber:simulated")).length === 1, "the last piece usage");
    // While the destination rings, neither the engine nor transcription receives audio.
    transport.callerAudio(100);
    expect(first.audioBytes).toBe(heard);

    transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    await waitFor(() => piece.sessions.length === 2, "the return leg piece to open");
    await tick();
    const back = piece.sessions[1];
    transport.callerAudio(20);
    expect(back?.audioBytes).toBeGreaterThan(0);
    expect(first.audioBytes).toBe(heard);
    transport.callerHangup();
    await session.done;
    expect(back?.closed).toBe(1);
    expect(first.closed).toBe(1);
    expect(await kindsOf(app, callId)).not.toContain("transcriber_failed");
  });
});
