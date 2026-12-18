// Conversation over test-controlled transport: engine failure (Review Focus 1 and 2), call duration cap, and
// cost cap.
import { mkdtemp, open, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encryptSecret, recordingPath, withSystem } from "@deskvoice/core";
import type { SimulatedScript } from "@deskvoice/voice-engine";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { notificationsOf, putSetting, tasksOf } from "../../../packages/tools/test/helpers";
import { crmSimulado } from "../../../packages/tools/test/agenda";
import { createAgendaHorariosLivres } from "../../../packages/tools/src/tools/agenda_horarios_livres";
import { createAgendaMarcar } from "../../../packages/tools/src/tools/agenda_marcar";
import { createAgendaRemarcar } from "../../../packages/tools/src/tools/agenda_remarcar";
import { EngineTimeoutError, type VoiceEngine } from "@deskvoice/voice-engine";
import type { Tool } from "@deskvoice/tools";
import { z } from "zod";
import geminiLive from "../../../packages/voice-engine/src/engines/gemini-live";
import openaiRealtime from "../../../packages/voice-engine/src/engines/openai-realtime";
import { startFakeProvider } from "../../../packages/voice-engine/src/testing/fake-provider";
import { startCallSession, type CallSession } from "./call-session";
import {
  approvalsOf,
  callOf,
  createAgent,
  createCall,
  createOrganization,
  decideApproval,
  eventsOf,
  kindsOf,
  ledgerOf,
  manualEngine,
  manualTransport,
  type ManualTransport,
  pricedSimulatedEngine,
  secretKey,
  sessionHarness,
  type AgentOptions,
  type ManualEngine,
  type SessionHarness,
} from "./testing/db";
import { waitFor } from "./testing/helpers";
import { IDLE_ASK, IDLE_ASK_AGAIN, IDLE_END_MS, IDLE_FAREWELL, IDLE_FIRST_MS, IDLE_SECOND_MS } from "./caller-idle";
import { AFTER_CLOSE_MS, AFTER_WORDS_MS, ASK_TO_REPEAT, WHILE_SPEAKING_MS, WITHOUT_WORDS_MS } from "./silence-guard";
import { failureTone } from "./transport";
import { recordingNoticeOf } from "./session-config";

const PORTUGUESE_RECORDING_NOTICE = recordingNoticeOf(undefined, "pt-BR");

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

async function scene(label: string, agent: AgentOptions, manual?: ManualEngine, direction: "inbound" | "outbound" = "inbound") {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, agent);
  // A test can create multiple scenarios. Close the prior approval listener before starting the next one.
  await harness?.approvals.close();
  harness = await sessionHarness(app, manual ? [manual.engine] : [pricedSimulatedEngine(60)]);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now(), direction);
  const transport = manualTransport();
  const start = (): CallSession => startCallSession((harness as SessionHarness).deps, { organizationId, callId, agentId, transport });
  return { organizationId, agentId, callId, transport, start, harness };
}

const summaries = async (organizationId: string) => (await tasksOf(app, organizationId)).filter((task) => task.kind === "summarize_call");

describe("engine failure in the middle of a call (Review Focus 1)", { timeout: 120_000 }, () => {
  const script: SimulatedScript = [{ say: "Só um momento." }, { fail: "OpenAI Realtime: the connection dropped (code 1006)" }];

  it("with a transfer number, records engine_failed, notifies the dashboard, plays a tone, and transfers the caller", async () => {
    const { organizationId, callId, transport, start } = await scene("engine-fail-transfer", { script, greeting: "Bom dia.", transferTo: "+5531988887777" });
    expect(await start().done).toEqual({ status: "transferred", endReason: "engine_failed", costCents: expect.any(Number) });

    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual([
      "call_started", "call_answered", "recording_notice", "transcript_agent", "transcript_agent", "engine_failed", "transfer_started", "call_ended", "task_queued", "task_queued",
    ]);
    expect(events[5]?.payload).toEqual({ engine: "simulated", error: "OpenAI Realtime: the connection dropped (code 1006)" });
    expect(events[6]?.payload).toEqual({ to: "+5531988887777", reason: "engine_failed" });
    expect(await callOf(app, callId)).toMatchObject({ status: "transferred", end_reason: "engine_failed" });

    // The caller hears a failure signal and is transferred rather than hearing silence.
    expect(transport.transferredTo).toBe("+5531988887777");
    expect(transport.hangups).toBe(0);
    const spoken = transport.sentBytes - failureTone().length;
    expect(spoken).toBeGreaterThan(0);
    expect(spoken % 320).toBe(0);

    const notices = await notificationsOf(app, organizationId);
    expect(notices).toMatchObject([{ channel: "panel", call_id: callId }]);
    expect(notices[0]?.body).toMatch(/voice engine dropped during a call.*transferred to \+5531988887777/);
    expect(await summaries(organizationId)).toHaveLength(1);
  });

  it("without a transfer number, records the failure, plays a tone, ends the call, and marks it failed", async () => {
    const { organizationId, callId, transport, start } = await scene("engine-fail-hangup", { script });
    expect(await start().done).toMatchObject({ status: "failed", endReason: "engine_failed" });

    expect(await kindsOf(app, callId)).toEqual(["call_started", "call_answered", "recording_notice", "transcript_agent", "transcript_agent", "engine_failed", "call_ended", "task_queued", "task_queued"]);
    expect(await callOf(app, callId)).toMatchObject({ status: "failed", end_reason: "engine_failed", ended_at: expect.any(Date) });
    expect(transport.transferredTo).toBeNull();
    expect(transport.hangups).toBe(1);
    expect(transport.sentBytes).toBeGreaterThanOrEqual(failureTone().length);
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/The call ended because the agent has no transfer number/);
  });

  it("keeps the call active when an engine error does not close the session", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start } = await scene("engine-error-only", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    manual.emit("error", new Error("resposta recusada pelo provedor"));
    manual.emit("transcript", { speaker: "agent", text: "Continuo aqui." });
    await waitFor(async () => (await kindsOf(app, callId)).includes("transcript_agent"), "the transcript");
    expect(await kindsOf(app, callId)).not.toContain("engine_failed");
    expect((await callOf(app, callId)).status).toBe("in_progress");

    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    expect(transport.closes).toBe(1);
    expect(transport.hangups).toBe(0);
  });
});

describe("missing engine key when answering a call (Review Focus 2)", { timeout: 120_000 }, () => {
  async function refused(
    label: string,
    manual: ManualEngine,
    setup: (organizationId: string) => Promise<void> = async () => undefined,
    endReason: "engine_not_configured" | "engine_refused" = "engine_not_configured",
  ) {
    const made = await scene(label, { engine: "manual", greeting: "Bom dia.", transferTo: "+5531988887777" }, manual);
    await setup(made.organizationId);
    expect(await made.start().done).toEqual({ status: "refused", endReason, costCents: 0 });
    return made;
  }

  it("a missing key records call_refused with the reason, shows a configuration notice, and gives the caller a tone before hang-up", async () => {
    const manual = manualEngine();
    const { organizationId, callId, transport } = await refused("engine-no-key", manual);

    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "call_refused", "call_ended", "task_queued", "task_queued"]);
    expect(events[1]?.payload).toEqual({ reason: "engine_not_configured", engine: "manual", detail: "no API key is saved for this voice engine" });
    expect(await callOf(app, callId)).toMatchObject({ status: "refused", end_reason: "engine_not_configured", answered_at: null, ended_at: expect.any(Date) });
    // The engine was never called, and the caller heard the signal before hang-up.
    expect(manual.configs).toEqual([]);
    expect(transport.sentBytes).toBe(failureTone().length);
    expect(transport.hangups).toBe(1);
    expect(transport.transferredTo).toBeNull();

    const notices = await notificationsOf(app, organizationId);
    expect(notices).toMatchObject([{ channel: "panel", call_id: callId }]);
    expect(notices[0]?.body).toMatch(/refused.*Motor de teste.*no API key is saved.*Set or correct the API key under Settings/);
    expect(await ledgerOf(app, callId)).toEqual([]);
    expect(await summaries(organizationId)).toHaveLength(1);
  });

  it("refuses an undecryptable key encrypted with a different master key without leaking it", async () => {
    const manual = manualEngine();
    const { callId } = await refused("engine-bad-cipher", manual, (organizationId) =>
      putSetting(app, organizationId, "engine.manual.api_key", encryptSecret("sk-segredo-123", Buffer.alloc(32, 7))),
    );
    const refusal = (await eventsOf(app, callId))[1];
    expect(refusal?.payload).toMatchObject({ reason: "engine_not_configured", detail: expect.stringContaining("cannot be read") });
    expect(JSON.stringify(await eventsOf(app, callId))).not.toContain("sk-segredo-123");
    expect(manual.configs).toEqual([]);
  });

  it("on an invalid key rejected by the provider, gives the provider's reason for refusing", async () => {
    const manual = manualEngine({ connectError: "OpenAI Realtime: não foi possível conectar (code 401)" });
    const { organizationId, callId, transport } = await refused(
      "engine-invalid-key",
      manual,
      (organizationId) => putSetting(app, organizationId, "engine.manual.api_key", encryptSecret("sk-errada", secretKey)),
      "engine_refused",
    );
    expect(manual.keys).toEqual(["sk-errada"]);
    expect((await eventsOf(app, callId))[1]?.payload).toMatchObject({ reason: "engine_refused", detail: expect.stringContaining("code 401") });
    expect(transport.hangups).toBe(1);
    // The key is present and was sent. Prompt to check the provider account and key rather than asking to
    // register it.
    const notice = (await notificationsOf(app, organizationId))[0]?.body ?? "";
    expect(notice).toMatch(/rejected the session or could not be reached: .*code 401/);
    expect(notice).toMatch(/provider balance/);
    expect(notice).not.toMatch(/Cadastre/);
  });

  it("if the engine is not installed, refuses the call and asks the operator to choose another engine", async () => {
    const { organizationId, callId } = await refused("engine-unknown", manualEngine({ id: "outro" }));
    expect((await eventsOf(app, callId))[1]?.payload).toMatchObject({ reason: "engine_not_configured", detail: 'the voice engine "manual" is not installed' });
    const notice = (await notificationsOf(app, organizationId))[0]?.body ?? "";
    expect(notice).toMatch(/is unavailable on this installation: .*Choose another voice engine/);
    expect(notice).not.toMatch(/Cadastre/);
  });

  it("supplies the engine with the decrypted key and the agent's instructions, voice, language, and tools", async () => {
    const manual = manualEngine();
    const made = await scene("engine-with-key", { engine: "manual", instructions: "Você atende a clínica.", greeting: "Bom dia.", tools: ["end_call", "notify_human", "nao_existe"] }, manual);
    await putSetting(app, made.organizationId, "engine.manual.api_key", encryptSecret("sk-certa", secretKey));
    const session = made.start();
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("call_answered"), "the call to be answered");
    expect(manual.keys).toEqual(["sk-certa"]);
    expect(manual.configs).toMatchObject([{ instructions: "Você atende a clínica.", greeting: `${PORTUGUESE_RECORDING_NOTICE} Bom dia.`, language: "pt-BR" }]);
    expect(manual.configs[0]?.tools.map((tool) => tool.name)).toEqual(["end_call", "notify_human"]);
    expect(made.harness.logs.some((entry) => entry.message.includes("not installed") && entry.fields?.tool === "nao_existe")).toBe(true);

    // Audio flows both ways and interruption discards pending speech.
    made.transport.callerAudio(60);
    manual.emit("audio", Buffer.alloc(640));
    // Before discarding speech, tell the engine how much played so it can trim the conversation history.
    made.transport.spoken = 20;
    let playedBeforeClear: number[] = [];
    made.transport.clearAudio = () => void ((made.transport.cleared += 1), (playedBeforeClear = [...manual.played]));
    manual.emit("interrupted");
    expect([manual.audioBytes, made.transport.sentBytes, made.transport.cleared]).toEqual([960, 640, 1]);
    expect(playedBeforeClear).toEqual([20]);

    // If the model calls a tool the agent has not enabled, it receives the refusal and the attempt remains
    // traceable.
    manual.emit("toolCall", { id: "t1", name: "transfer_to_human", args: {} });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect(manual.toolResults[0]).toMatchObject({ id: "t1", result: { ok: false } });
    expect((await eventsOf(app, made.callId)).slice(-2)).toMatchObject([
      { kind: "tool_called", payload: { name: "transfer_to_human" } },
      { kind: "tool_result", payload: { name: "transfer_to_human", ok: false } },
    ]);
    made.transport.callerHangup();
    await session.done;
    expect(manual.closed).toBe(1);
  });

  it("logs only a size marker in tool_called for oversized text sent to an installed tool that is off for the agent", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("tool-called-too-long", { engine: "manual", tools: ["end_call"] }, manual);
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    const message = "a".repeat(200_000);
    manual.emit("toolCall", { id: "t1", name: "notify_human", args: { message } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect(manual.toolResults[0]).toMatchObject({ id: "t1", result: { ok: false } });
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "tool_called")?.payload).toEqual({
      name: "notify_human",
      args: { omitted: "too_long", chars: JSON.stringify({ message }).length },
    });
    const leaked = await withSystem(app, (q) =>
      q.one<{ n: number }>("select count(*)::int as n from call_events where call_id = $1 and position(repeat('a', 16001) in payload::text) > 0", [made.callId]),
    );
    expect(leaked?.n).toBe(0);
    made.transport.callerHangup();
    await session.done;
  });

  it("hides agenda tools from the engine when the client is missing even if enabled, and offers them when the client is present", async () => {
    const agenda = ["agenda_horarios_livres", "agenda_marcar", "agenda_remarcar"];
    const unwired = manualEngine({ keyless: true });
    const without = await scene("agenda-unwired", { engine: "manual", tools: [...agenda, "notify_human"] }, unwired);
    const first = without.start();
    await waitFor(() => unwired.configs.length === 1, "the engine to connect");
    expect(unwired.configs[0]?.tools.map((tool) => tool.name)).toEqual(["notify_human"]);
    without.transport.callerHangup();
    await first.done;

    const crm = crmSimulado();
    const wired = manualEngine({ keyless: true });
    const made = await scene("agenda-wired", { engine: "manual", tools: [...agenda, "notify_human"] }, wired);
    for (const tool of [createAgendaHorariosLivres({ agenda: crm }), createAgendaMarcar({ agenda: crm }), createAgendaRemarcar({ agenda: crm })]) made.harness.deps.tools.set(tool.name, tool);
    const session = made.start();
    await waitFor(() => wired.configs.length === 1, "the engine to connect");
    expect(wired.configs[0]?.tools.map((tool) => tool.name)).toEqual([...agenda, "notify_human"]);
    wired.emit("toolCall", { id: "t1", name: "agenda_horarios_livres", args: { service_type: "Consulta" } });
    await waitFor(() => wired.toolResults.length === 1, "the tool result");
    expect(wired.toolResults[0]?.result).toMatchObject({ ok: true, data: { timezone: "America/Sao_Paulo" } });
    expect(crm.pedidos.horarios).toHaveLength(1);
    made.transport.callerHangup();
    await session.done;
  });

  it("offeredTools lists only the tools passed to the segment engine, omitting a configured agenda tool if its client is missing", async () => {
    let seen: ReadonlySet<string> | undefined;
    const probe: Tool = {
      name: "sonda",
      description: "Lê o contexto (teste).",
      parameters: { type: "object", properties: {} },
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        seen = ctx.offeredTools;
        return { ok: true, message: "ok" };
      },
    };
    const manual = manualEngine({ keyless: true });
    const made = await scene("offered-tools", { engine: "manual", tools: ["sonda", "agenda_horarios_livres", "create_task", "notify_human", "nao_existe"] }, manual);
    made.harness.deps.tools.set(probe.name, probe);
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(made.harness.deps.tools.get("agenda_horarios_livres")?.available).toBe(false);
    manual.emit("toolCall", { id: "t1", name: "sonda", args: {} });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect([...(seen ?? [])].sort()).toEqual(manual.configs[0]?.tools.map((tool) => tool.name).sort());
    expect([...(seen ?? [])].sort()).toEqual(["create_task", "notify_human", "sonda"]);
    made.transport.callerHangup();
    await session.done;
  });

  it("passes the agent's vocabulary to the engine, or an empty list if no terms are configured", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("engine-vocabulary", { engine: "manual", vocabulary: ["Mendonça", "ARCANEX Voice"] }, manual);
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(manual.configs[0]?.vocabulary).toEqual(["Mendonça", "ARCANEX Voice"]);
    made.transport.callerHangup();
    await session.done;

    const plain = manualEngine({ keyless: true });
    const without = await scene("engine-no-vocabulary", { engine: "manual" }, plain);
    const second = without.start();
    await waitFor(() => plain.configs.length === 1, "the engine to connect");
    expect(plain.configs[0]?.vocabulary).toEqual([]);
    without.transport.callerHangup();
    await second.done;
  });

  it("passes the agent's listening environment to the engine and defaults to normal", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("engine-noisy", { engine: "manual", listeningEnvironment: "noisy" }, manual);
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(manual.configs[0]?.listeningEnvironment).toBe("noisy");
    made.transport.callerHangup();
    await session.done;

    const plain = manualEngine({ keyless: true });
    const without = await scene("engine-normal", { engine: "manual" }, plain);
    const second = without.start();
    await waitFor(() => plain.configs.length === 1, "the engine to connect");
    expect(plain.configs[0]?.listeningEnvironment).toBe("normal");
    without.transport.callerHangup();
    await second.done;
  });

  it("on a call originated by the agent, skips the greeting and lets the recipient speak first", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("engine-outbound", { engine: "manual", greeting: "Bom dia." }, manual, "outbound");
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(manual.configs[0]?.greeting).toBeUndefined();
    // With no greeting, play the notice as soon as the person answers.
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    expect(manual.said).toEqual([PORTUGUESE_RECORDING_NOTICE]);
    made.transport.callerHangup();
    await session.done;
    expect((await eventsOf(app, made.callId))[0]?.payload).toMatchObject({ direction: "outbound" });
  });
});

describe("unresponsive AI provider", { timeout: 120_000 }, () => {
  it("when connect never resolves, times out the call with a refusal event, dashboard notice, and caller tone", async () => {
    const manual = manualEngine({ keyless: true, connectHangs: true });
    const { organizationId, callId, transport, start, harness } = await scene("engine-hangs", { engine: "manual", greeting: "Bom dia.", transferTo: "+5531988887777" }, manual);
    const session = start();
    await waitFor(() => harness.timers.held().includes(15_000), "the connect deadline");
    expect(await kindsOf(app, callId)).toEqual(["call_started"]);

    expect(harness.timers.fire(15_000)).toBe(1);
    expect(await session.done).toEqual({ status: "refused", endReason: "engine_not_responding", costCents: 0 });
    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "call_refused", "call_ended", "task_queued", "task_queued"]);
    expect(events[1]?.payload).toEqual({ reason: "engine_not_responding", engine: "manual", detail: expect.stringContaining("did not answer in 15 s") });
    expect(await callOf(app, callId)).toMatchObject({ status: "refused", end_reason: "engine_not_responding" });
    expect(transport.sentBytes).toBe(failureTone().length);
    expect(transport.hangups).toBe(1);
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/Motor de teste provider did not respond/);
    expect(harness.timers.held()).toEqual([]);
  });

  it("handles EngineTimeoutError as the same refusal and includes the reason from the engine", async () => {
    const manual = manualEngine({ keyless: true, connectError: new EngineTimeoutError("Gemini Live: o provedor não confirmou a sessão em 10 s") });
    const { callId, transport, start, harness } = await scene("engine-timeout", { engine: "manual" }, manual);
    expect(await start().done).toMatchObject({ status: "refused", endReason: "engine_not_responding" });
    expect((await eventsOf(app, callId))[1]?.payload).toMatchObject({ reason: "engine_not_responding", detail: expect.stringContaining("não confirmou a sessão em 10 s") });
    expect(transport.sentBytes).toBe(failureTone().length);
    // The conversation timer was canceled and nothing remains armed.
    expect(harness.timers.held()).toEqual([]);
  });
});

describe("recording notice", { timeout: 120_000 }, () => {
  const OPERATOR_TEXT = "Esta ligação pode ser gravada para a sua segurança.";
  async function answered(label: string, setting?: unknown) {
    const manual = manualEngine({ keyless: true });
    const made = await scene(label, { engine: "manual", greeting: "Clínica Bem Viver, bom dia." }, manual);
    if (setting !== undefined) await putSetting(app, made.organizationId, "recording_notice.text", setting, false);
    const session = made.start();
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    manual.emit("transcript", { speaker: "agent", text: manual.configs[0]?.greeting ?? "" });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("transcript_agent"), "the opening transcript");
    made.transport.callerHangup();
    await session.done;
    return { manual, events: await eventsOf(app, made.callId) };
  }

  it("with no installation setting, plays the default recording notice before greeting and writes its event after answer and before first speech", async () => {
    const { manual, events } = await answered("notice-default");
    expect(manual.configs[0]?.greeting).toBe(`${PORTUGUESE_RECORDING_NOTICE} Clínica Bem Viver, bom dia.`);
    expect(manual.said).toEqual([]);
    expect(events.slice(0, 4).map((event) => event.kind)).toEqual(["call_started", "call_answered", "recording_notice", "transcript_agent"]);
    expect(events[2]?.payload).toEqual({ text: PORTUGUESE_RECORDING_NOTICE });
    expect(PORTUGUESE_RECORDING_NOTICE).toBe("Esta ligação é atendida por uma assistente virtual e a conversa fica registrada.");
  });

  it("uses the operator's text in place of the default", async () => {
    const { manual, events } = await answered("notice-operator", `  ${OPERATOR_TEXT}  `);
    expect(manual.configs[0]?.greeting).toBe(`${OPERATOR_TEXT} Clínica Bem Viver, bom dia.`);
    expect(events[2]).toEqual({ kind: "recording_notice", payload: { text: OPERATOR_TEXT } });
  });

  it("falls back to the default notice when the setting is blank or not text", async () => {
    for (const [index, blank] of ["", "   ", null, 42].entries()) {
      const { manual, events } = await answered(`notice-blank-${index}`, blank);
      expect(manual.configs[0]?.greeting, JSON.stringify(blank)).toBe(`${PORTUGUESE_RECORDING_NOTICE} Clínica Bem Viver, bom dia.`);
      expect(events[2]).toEqual({ kind: "recording_notice", payload: { text: PORTUGUESE_RECORDING_NOTICE } });
    }
  });

  it("when an agent has no greeting, opens with the recording notice alone", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("notice-no-greeting", { engine: "manual" }, manual);
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(manual.configs[0]?.greeting).toBe(PORTUGUESE_RECORDING_NOTICE);
    made.transport.callerHangup();
    await session.done;
  });

  it("on an outbound call, speaks the recording notice through say as soon as the recipient answers and omits the greeting", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("notice-outbound", { engine: "manual", greeting: "Bom dia." }, manual, "outbound");
    await putSetting(app, made.organizationId, "recording_notice.text", OPERATOR_TEXT, false);
    const session = made.start();
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    expect(manual.configs[0]?.greeting).toBeUndefined();
    expect(manual.said).toEqual([OPERATOR_TEXT]);
    made.transport.callerHangup();
    await session.done;
    expect((await eventsOf(app, made.callId)).slice(0, 3).map((event) => event.kind)).toEqual(["call_started", "call_answered", "recording_notice"]);
  });
});

describe("per-organization audio recording (record 0016)", { timeout: 120_000 }, () => {
  /** A short call with speech on both sides, plus its expected recording path. */
  async function talk(label: string, recording?: unknown, minFreeBytes?: number) {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene(label, { engine: "manual", greeting: "Bom dia." }, manual);
    if (recording !== undefined) await putSetting(app, made.organizationId, "calls.recording_enabled", recording, false);
    const session = startCallSession({ ...made.harness.deps, recordingsDir: dir, recordingMinFreeBytes: minFreeBytes }, { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    made.transport.callerAudio(200);
    manual.emit("audio", Buffer.alloc(320, 1));
    made.transport.callerHangup();
    await session.done;
    return { dir, callId: made.callId, file: recordingPath(dir, made.organizationId, made.callId), cleanup: () => rm(dir, { recursive: true, force: true }) };
  }

  it("recording is off by default and stays off for any setting other than true", async () => {
    for (const [index, value] of [undefined, false, "true", 1].entries()) {
      const { dir, cleanup } = await talk(`recording-off-${index}`, value);
      expect(await readdir(dir), JSON.stringify(value)).toEqual([]);
      await cleanup();
    }
  });

  it("writes a stereo WAV to the organization's directory when recording is enabled", async () => {
    const { file, callId, cleanup } = await talk("recording-on", true);
    const wav = await readFile(file);
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    expect(await readdir(path.dirname(file))).toEqual([path.basename(file)]); // without .part
    expect(await kindsOf(app, callId)).not.toContain("recording_skipped");
    expect(await kindsOf(app, callId)).not.toContain("recording_failed");
    await cleanup();
  });

  it("when the caller hangs up with speech queued, excludes unplayed audio from the recording (issue #109)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-cut-at-end", { engine: "manual", greeting: "Bom dia." }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession({ ...made.harness.deps, recordingsDir: dir }, { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    // The engine sends 20 seconds of speech faster than real time. The call drops at 5 seconds.
    manual.emit("audio", Buffer.alloc(20 * 8000 * 2, 1));
    made.harness.clock.advance(5000);
    made.transport.callerHangup();
    await session.done;
    const wav = await readFile(recordingPath(dir, made.organizationId, made.callId));
    const seconds = wav.readUInt32LE(40) / (8000 * 2 * 2); // PCM16 estéreo a 8 kHz
    expect(seconds).toBeGreaterThan(4.5);
    expect(seconds).toBeLessThan(5.5);
    await rm(dir, { recursive: true, force: true });
  });

  it("when the agent ends the call with speech queued, records the whole utterance and plays it before hanging up", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-agent-ends", { engine: "manual", greeting: "Bom dia.", tools: ["end_call"] }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession({ ...made.harness.deps, recordingsDir: dir }, { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    // Send 20 seconds of goodbye audio at once. Advance 5 seconds and the agent ends the call.
    manual.emit("audio", Buffer.alloc(20 * 8000 * 2, 1));
    manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "Fim.", farewell: "Até logo." } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    made.harness.clock.advance(5000);
    made.harness.timers.fire(6000);
    await session.done;
    const wav = await readFile(recordingPath(dir, made.organizationId, made.callId));
    expect(wav.readUInt32LE(40) / (8000 * 2 * 2)).toBeGreaterThan(19.5);
    await rm(dir, { recursive: true, force: true });
  });

  it("a full disk mid-call records recording_failed immediately, keeps the call active, and leaves no partial file (issue #103)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-fails-midway", { engine: "manual", greeting: "Bom dia." }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession({ ...made.harness.deps, recordingsDir: dir }, { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");

    // Make `write` fail for every `fs/promises` file as if the disk were full.
    const probe = await open(path.join(dir, "probe"), "w");
    const write = vi.spyOn(Object.getPrototypeOf(probe) as { write: () => Promise<unknown> }, "write");
    await probe.close();
    await rm(path.join(dir, "probe"));
    write.mockRejectedValue(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
    try {
      for (let second = 0; second < 3; second += 1) {
        made.harness.clock.advance(1000);
        made.transport.callerAudio(1000);
      }
      await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_failed"), "the recording failure event");
      // The call continues. Caller speech still reaches the engine and the agent still responds.
      const heard = manual.audioBytes;
      made.transport.callerAudio(200);
      expect(manual.audioBytes).toBeGreaterThan(heard);
      manual.emit("audio", Buffer.alloc(320, 1));
      expect(made.transport.sentBytes).toBeGreaterThan(0);
      expect((await callOf(app, made.callId)).status).toBe("in_progress");
      made.transport.callerHangup();
      await session.done;
    } finally {
      write.mockRestore();
    }

    const events = await eventsOf(app, made.callId);
    const kinds = events.map((event) => event.kind);
    expect(events.find((event) => event.kind === "recording_failed")?.payload).toEqual({ reason: "disk_full", error: "ENOSPC: no space left on device, write" });
    expect(kinds.filter((kind) => kind === "recording_failed")).toHaveLength(1);
    expect(kinds.indexOf("recording_failed")).toBeLessThan(kinds.indexOf("call_ended")); // recorded immediately rather than at call end
    expect(await callOf(app, made.callId)).toMatchObject({ status: "completed", end_reason: "caller_hangup" });
    expect(await readdir(path.dirname(recordingPath(dir, made.organizationId, made.callId)))).toEqual([]); // nem .wav, nem .part
    await rm(dir, { recursive: true, force: true });
  });

  it("below the free-space threshold, continues without recording and gives the reason in the timeline", async () => {
    const { dir, callId, cleanup } = await talk("recording-low-disk", true, Number.MAX_SAFE_INTEGER);
    expect(await readdir(dir)).toEqual([]);
    const events = await eventsOf(app, callId);
    const skipped = events.find((event) => event.kind === "recording_skipped");
    expect(skipped?.payload).toEqual({ reason: "low_disk", freeBytes: expect.any(Number), minFreeBytes: Number.MAX_SAFE_INTEGER });
    // The conversation proceeded and ended normally.
    expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(["call_answered", "recording_notice", "call_ended"]));
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "caller_hangup" });
    await cleanup();
  });
});

describe("hang up with a goodbye", { timeout: 120_000 }, () => {
  it("end_call with farewell lets the model speak the farewell once before ending the call", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("end-farewell", { engine: "manual", tools: ["end_call"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "A cliente se despediu.", farewell: "Foi um prazer, Jéssica! Tenha um ótimo dia." } });
    // The tool returns the goodbye for the model to say once. The system never requests a second reading.
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect(manual.toolResults[0]?.result).toMatchObject({ ok: true, message: expect.stringContaining('"Foi um prazer, Jéssica! Tenha um ótimo dia."') });
    expect(manual.said).toEqual([]);
    // The call remains active while playing the goodbye.
    expect(transport.hangups).toBe(0);
    expect((await callOf(app, callId)).status).toBe("in_progress");

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "end_call" });
    expect(transport.hangups).toBe(1);
  });
});

describe("silence guard (antipattern 15)", { timeout: 120_000 }, () => {
  it("if caller speech gets no agent reply, closes the turn, asks for repetition, and records caller_unanswered with the specified payload", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).toContain(AFTER_WORDS_MS);
    harness.clock.advance(AFTER_WORDS_MS);
    expect(harness.timers.fire(AFTER_WORDS_MS)).toBe(1);
    expect(manual.callerTurnsClosed).toBe(1);
    expect(manual.said).toEqual([]);

    harness.clock.advance(AFTER_CLOSE_MS);
    expect(harness.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    expect(manual.said).toEqual([ASK_TO_REPEAT["pt-BR"]]);
    await waitFor(async () => (await kindsOf(app, callId)).filter((kind) => kind === "caller_unanswered").length === 2, "the guard events");
    const guardEvents = (await eventsOf(app, callId)).filter((event) => event.kind === "caller_unanswered");
    expect(guardEvents.map((event) => event.payload)).toEqual([
      { action: "turn_closed", waitedMs: AFTER_WORDS_MS, words: true },
      { action: "asked_to_repeat", waitedMs: AFTER_WORDS_MS + AFTER_CLOSE_MS, words: true },
    ]);

    // The agent responds, disarming the guard without further actions.
    manual.emit("callerActivity", { words: false });
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);
    manual.emit("audio", Buffer.alloc(320));
    expect(harness.timers.held()).not.toContain(WHILE_SPEAKING_MS);

    // This `callerActivity` falls within the 20 ms audio window above, so it does not arm the guard. This
    // check covers hang-up clearing timers without ending another turn. It does not cover S16 (`finish`
    // without `guard.stop()`), which has test "quem ligou desliga com a guarda armada" below.
    manual.emit("callerActivity", { words: true });
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    expect(harness.timers.held()).toEqual([]);
    expect(manual.callerTurnsClosed).toBe(1);
  });
});

describe("silence guard: end of speech detected by VAD (DESA-586)", { timeout: 120_000 }, () => {
  it("T7: passes VAD speech end to the guard, which closes 2,5 s later and ignores transcript-based end", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard-vad-stopped", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // Long speech without text arms the noise deadline. At 10 seconds, VAD reports end of speech.
    manual.emit("callerActivity", { words: false });
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);
    harness.clock.advance(10_000);
    manual.emit("callerTurnEnded", { source: "vad" });
    expect(harness.timers.held()).not.toContain(WHILE_SPEAKING_MS);
    expect(harness.timers.held()).toContain(AFTER_WORDS_MS);
    harness.clock.advance(AFTER_WORDS_MS);
    expect(harness.timers.fire(AFTER_WORDS_MS)).toBe(1);
    expect(manual.callerTurnsClosed).toBe(1);
    await waitFor(async () => (await kindsOf(app, callId)).includes("caller_unanswered"), "the guard event");
    // The agent responds, disarming the guard.
    manual.emit("audio", Buffer.alloc(320));
    await new Promise((resolve) => setImmediate(resolve));

    // With a transcription-based ending such as Gemini's, the noise deadline remains armed and ends the turn
    // at 20 seconds.
    harness.clock.advance(1000);
    manual.emit("callerActivity", { words: false });
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);
    harness.clock.advance(10_000);
    manual.emit("callerTurnEnded", { source: "transcript" });
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);
    harness.clock.advance(WHILE_SPEAKING_MS - 10_000);
    expect(harness.timers.fire(WHILE_SPEAKING_MS)).toBe(1);
    expect(manual.callerTurnsClosed).toBe(2);
    await waitFor(async () => (await kindsOf(app, callId)).filter((kind) => kind === "caller_unanswered").length === 2, "the second guard event");
    const guardEvents = (await eventsOf(app, callId)).filter((event) => event.kind === "caller_unanswered");
    expect(guardEvents.map((event) => event.payload)).toEqual([
      { action: "turn_closed", waitedMs: 10_000 + AFTER_WORDS_MS, words: false },
      { action: "turn_closed", waitedMs: WHILE_SPEAKING_MS, words: false },
    ]);

    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });
});

describe("silence guard: tool use and farewell", { timeout: 120_000 }, () => {
  it("pauses the guard during approval and resumes it after the tool finishes", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard-approval", { engine: "manual", tools: ["request_approval"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("toolCall", { id: "t1", name: "request_approval", args: { question: "Posso dar 10% de desconto?", context: "Cliente antiga." } });
    const approval = await waitFor(async () => (await approvalsOf(app, callId)).find((candidate) => candidate.status === "pending"), "the approval to wait for the panel");
    // Caller speech while a person decides an approval does not arm the guard.
    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);

    await decideApproval(app, approval.id, "approved", harness.clock.now());
    await waitFor(async () => manual.toolResults.length === 1, "the tool result");
    // Restore the guard after the tool finishes so it works for the rest of the call.
    await waitFor(async () => {
      manual.emit("callerActivity", { words: true });
      return harness.timers.held().includes(AFTER_WORDS_MS);
    }, "the guard to arm again");
    harness.clock.advance(AFTER_WORDS_MS);
    harness.timers.fire(AFTER_WORDS_MS);
    expect(manual.callerTurnsClosed).toBe(1);

    transport.callerHangup();
    await session.done;
  });

  it("after end_call, does not close turns or ask for repetition during the farewell", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, start, harness } = await scene("silence-guard-farewell", { engine: "manual", tools: ["end_call"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "Fim.", farewell: "Até logo." } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    await new Promise((resolve) => setImmediate(resolve)); // a ferramenta termina de vez (toolFinished)
    // The caller can still speak during the goodbye, but the guard has stopped and no timer arms.
    manual.emit("callerActivity", { words: true });
    manual.emit("callerActivity", { words: false });
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);
    expect(harness.timers.held()).not.toContain(WITHOUT_WORDS_MS);
    expect(harness.timers.held()).not.toContain(WHILE_SPEAKING_MS);
    expect(manual.callerTurnsClosed).toBe(0);
    expect(manual.said).toEqual([]);

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "end_call" });
  });
});

describe("still there prompt (item 9 in the second Vapi batch)", { timeout: 120_000 }, () => {
  it("on a silent call, prompts twice, says farewell, and ends with caller_silent after three caller_idle events before call_ended", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // The greeting contains 20 ms of speech. Begin timing after it plays.
    manual.emit("audio", Buffer.alloc(320));
    expect(harness.timers.held()).toContain(20 + IDLE_FIRST_MS);
    harness.clock.advance(20 + IDLE_FIRST_MS);
    expect(harness.timers.fire(20 + IDLE_FIRST_MS)).toBe(1);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"]]);

    harness.clock.advance(IDLE_SECOND_MS);
    expect(harness.timers.fire(IDLE_SECOND_MS)).toBe(1);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"], IDLE_ASK_AGAIN["pt-BR"]]);

    harness.clock.advance(IDLE_END_MS);
    expect(harness.timers.fire(IDLE_END_MS)).toBe(1);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"], IDLE_ASK_AGAIN["pt-BR"], IDLE_FAREWELL["pt-BR"]]);

    // Play the goodbye and then hang up.
    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_silent" });
    expect(transport.hangups).toBe(1);
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "caller_silent" });

    const events = await eventsOf(app, callId);
    const kinds = events.map((event) => event.kind);
    expect(events.filter((event) => event.kind === "caller_idle").map((event) => event.payload)).toEqual([
      { action: "asked", silentMs: IDLE_FIRST_MS },
      { action: "asked_again", silentMs: IDLE_FIRST_MS + IDLE_SECOND_MS },
      { action: "ended", silentMs: IDLE_FIRST_MS + IDLE_SECOND_MS + IDLE_END_MS },
    ]);
    expect(kinds.lastIndexOf("caller_idle")).toBeLessThan(kinds.indexOf("call_ended"));
    expect(events.find((event) => event.kind === "call_ended")?.payload).toMatchObject({ status: "completed", reason: "caller_silent" });
    expect(harness.timers.held()).toEqual([]);
  });

  it("with the agent setting off (decision B), 40 s of silence leaves the call active without an idle prompt", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle-off", { engine: "manual", callerIdleGuard: false }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("audio", Buffer.alloc(320));
    expect(harness.timers.held()).not.toContain(20 + IDLE_FIRST_MS);
    harness.clock.advance(40_000);
    for (let round = 0; round < 3; round++) for (const delay of new Set(harness.timers.held())) if (delay <= 40_000) harness.timers.fire(delay);
    expect(manual.said).not.toContain(IDLE_ASK["pt-BR"]);
    expect(manual.said).not.toContain(IDLE_FAREWELL["pt-BR"]);
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
    expect((await callOf(app, callId)).status).toBe("in_progress");

    transport.callerHangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
  });

  it("caller audio between reminders resets the idle timer and keeps the call active", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle-reset", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("audio", Buffer.alloc(320));
    harness.clock.advance(20 + IDLE_FIRST_MS);
    harness.timers.fire(20 + IDLE_FIRST_MS);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"]]);
    // Speech onset with no text still means the caller is present. Skip the second reminder.
    manual.emit("callerActivity", { words: false });
    expect(harness.timers.held()).not.toContain(IDLE_SECOND_MS);
    await waitFor(async () => (await kindsOf(app, callId)).includes("caller_idle"), "the first caller_idle");
    expect((await kindsOf(app, callId)).filter((kind) => kind === "caller_idle")).toHaveLength(1);

    transport.callerHangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
  });

  it("a caller interrupting a reminder resets the guard and the interrupted reminder does not count", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle-interrupted", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("audio", Buffer.alloc(320));
    harness.clock.advance(20 + IDLE_FIRST_MS);
    expect(harness.timers.fire(20 + IDLE_FIRST_MS)).toBe(1);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"]]);
    // The caller interrupts a reminder when it starts playing (1 seconds). Only `interrupted` occurs and
    // there is no `callerActivity`.
    manual.emit("audio", Buffer.alloc(320 * 50));
    expect(harness.timers.held()).toContain(1000 + IDLE_SECOND_MS);
    manual.emit("interrupted");
    // With no timer armed, wait for the next agent utterance.
    expect(harness.timers.held()).not.toContain(1000 + IDLE_SECOND_MS);
    expect(harness.timers.held()).not.toContain(IDLE_SECOND_MS);

    // After the agent replies for 20 ms and the caller stays quiet, restart the guard at the first reminder.
    manual.emit("audio", Buffer.alloc(320));
    harness.clock.advance(20 + IDLE_FIRST_MS);
    expect(harness.timers.fire(20 + IDLE_FIRST_MS)).toBe(1);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"], IDLE_ASK["pt-BR"]]);
    expect(manual.said).not.toContain(IDLE_ASK_AGAIN["pt-BR"]);
    await waitFor(async () => (await kindsOf(app, callId)).filter((kind) => kind === "caller_idle").length === 2, "the second caller_idle");
    const events = await eventsOf(app, callId);
    expect(events.filter((event) => event.kind === "caller_idle").map((event) => event.payload)).toEqual([
      { action: "asked", silentMs: IDLE_FIRST_MS },
      { action: "asked", silentMs: IDLE_FIRST_MS },
    ]);

    transport.callerHangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
  });

  it("stays silent through 40 s while an approval is pending and restarts the guard after the decision", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle-approval", { engine: "manual", tools: ["request_approval"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("audio", Buffer.alloc(320));
    manual.emit("toolCall", { id: "t1", name: "request_approval", args: { question: "Posso dar 10% de desconto?", context: "Cliente antiga." } });
    const approval = await waitFor(async () => (await approvalsOf(app, callId)).find((candidate) => candidate.status === "pending"), "the approval to wait for the panel");
    // The agent announces a lookup while the tool runs and the caller waits silently for 40 seconds.
    manual.emit("audio", Buffer.alloc(320 * 50));
    harness.clock.advance(40_000);
    const toolSaid = [...manual.said];
    for (const delay of new Set(harness.timers.held())) if (delay <= 40_000) harness.timers.fire(delay);
    // Only the tool's own phrase ("um instante") was spoken before silence.
    expect(manual.said).toEqual(toolSaid);
    expect(manual.said).not.toContain(IDLE_ASK["pt-BR"]);
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
    expect((await callOf(app, callId)).status).toBe("in_progress");

    await decideApproval(app, approval.id, "approved", harness.clock.now());
    await waitFor(async () => manual.toolResults.length === 1, "the tool result");
    // Reset the clock after the tool so the guard stays active in later turns.
    await waitFor(async () => harness.timers.held().includes(IDLE_FIRST_MS), "the guard to count again");

    transport.callerHangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
  });
});

describe("silence guard: audio window and hang-up", { timeout: 120_000 }, () => {
  it("adds the playback duration of small audio chunks and clears the window immediately on interruption", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard-window", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // One hundred 20 ms chunks (320 bytes of PCM16 8 kHz) arrive together as in production. The bridge
    // queues 2 seconds. The speech window uses their sum rather than only the last chunk.
    for (let piece = 0; piece < 100; piece++) manual.emit("audio", Buffer.alloc(320));
    harness.clock.advance(1990);
    // A late transcript for an answered utterance arrives during playback and does not arm the guard.
    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);
    // Once 2 seconds have played, caller text is a new utterance and arms the guard.
    harness.clock.advance(20);
    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).toContain(AFTER_WORDS_MS);

    // The agent replies for another 2 seconds and the caller interrupts. Discard the remainder and arm the
    // guard on the next speech event without waiting for discarded audio to "tocar".
    for (let piece = 0; piece < 100; piece++) manual.emit("audio", Buffer.alloc(320));
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);
    manual.emit("interrupted");
    manual.emit("callerActivity", { words: false });
    expect(transport.cleared).toBe(1);
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);

    transport.callerHangup();
    await session.done;
  });

  it("clears the guard's deadlines when the caller hangs up", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard-hangup", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).toContain(AFTER_WORDS_MS);
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    expect(harness.timers.held()).toEqual([]);
    expect(manual.callerTurnsClosed).toBe(0);
    expect(manual.said).toEqual([]);
  });
});

describe("per-turn latency (item 6 in the second Vapi batch)", { timeout: 120_000 }, () => {
  /** One reply with two 20 ms chunks. Only its first chunk ends the turn. */
  const answer = (manual: ManualEngine): void => {
    manual.emit("audio", Buffer.alloc(320));
    manual.emit("audio", Buffer.alloc(320));
  };
  /** One turn: caller speech ends, the clock advances `ms`, and the agent responds. */
  const turn = (manual: ManualEngine, clock: SessionHarness["clock"], ms: number): void => {
    manual.emit("callerTurnEnded", { source: "vad" });
    clock.advance(ms);
    answer(manual);
  };
  const latencyOf = async (callId: string) => (await eventsOf(app, callId)).filter((event) => event.kind === "turn_latency").map((event) => event.payload);

  async function answeredScene(label: string, agent: AgentOptions = { engine: "manual" }, direction: "inbound" | "outbound" = "inbound", engine: Parameters<typeof manualEngine>[0] = {}) {
    const manual = manualEngine({ keyless: true, ...engine });
    const made = await scene(label, agent, manual, direction);
    const session = made.start();
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("call_answered"), "the call to be answered");
    return { ...made, manual, session };
  }

  it("L1: records one event before call_ended for three turns of 400, 800 and 1200 ms, with p50 800 and maximum 1200", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l1");
    turn(manual, harness.clock, 400);
    turn(manual, harness.clock, 1200);
    turn(manual, harness.clock, 800);
    // Audio continuing the same reply without a new marker does not start a turn.
    harness.clock.advance(5000);
    answer(manual);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 3, p50Ms: 800, p90Ms: 1200, maxMs: 1200, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
    const kinds = await kindsOf(app, callId);
    expect(kinds.indexOf("turn_latency")).toBe(kinds.indexOf("call_ended") - 1);
  });

  it("measures from the last marker before the response and drops an older marker on interruption", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-last-mark");
    manual.emit("callerTurnEnded", { source: "vad" });
    harness.clock.advance(3000);
    turn(manual, harness.clock, 500);
    // The caller interrupted after a marker. Without a new marker, the next speech does not finish a turn.
    manual.emit("callerTurnEnded", { source: "vad" });
    manual.emit("interrupted");
    harness.clock.advance(2000);
    answer(manual);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 500, p90Ms: 500, maxMs: 500, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
  });

  it("L2: assigns a tool turn to toolTurns even when the tool started before the end of caller speech", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l2", { engine: "manual", tools: ["request_approval"] });
    turn(manual, harness.clock, 600);
    // The tool starts after speech ends and before the reply.
    manual.emit("callerTurnEnded", { source: "vad" });
    manual.emit("toolCall", { id: "t1", name: "nao_instalada", args: {} });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    harness.clock.advance(2500);
    answer(manual);
    // The caller finishes speaking and approval starts. The tool asks the engine to play its wait message
    // (`ctx.say`). It plays without answering anyone, so drop the open turn without adding it to
    // `toolTurns`, where the wait message would end a 300 ms turn, or to `guardTurns`.
    manual.emit("callerTurnEnded", { source: "vad" });
    harness.clock.advance(300);
    manual.emit("toolCall", { id: "t2", name: "request_approval", args: { question: "Posso dar 10% de desconto?", context: "Cliente antiga." } });
    await waitFor(async () => (await approvalsOf(app, callId)).some((candidate) => candidate.status === "pending"), "the approval to wait");
    await waitFor(() => manual.said.length === 1, "the waiting speech");
    answer(manual);
    // The tool is already in progress, awaiting approval, when caller speech ends.
    turn(manual, harness.clock, 900);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 600, p90Ms: 600, maxMs: 600, toolTurns: 2, toolP50Ms: 900, guardTurns: 0 }]);
  });

  /** The guard ends the caller's turn after the words arm it and the subsequent timer expires. */
  const guardCloses = (manual: ManualEngine, clock: SessionHarness["clock"], timers: SessionHarness["timers"]): void => {
    manual.emit("callerActivity", { words: true });
    clock.advance(AFTER_WORDS_MS);
    expect(timers.fire(AFTER_WORDS_MS)).toBe(1);
  };

  it("L3a: counts a 3000 ms response if the provider had already closed the turn and the engine took no action", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l3a");
    manual.closeCallerTurnResult = false;
    turn(manual, harness.clock, 800);
    harness.clock.advance(5000);
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    expect(manual.callerTurnsClosed).toBe(1);
    harness.clock.advance(3000 - AFTER_WORDS_MS);
    answer(manual);
    // Without a reply, the guard asks the caller to repeat. This finishes the turn and counts in
    // `guardTurns`.
    harness.clock.advance(5000);
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    harness.clock.advance(AFTER_CLOSE_MS);
    expect(harness.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    expect(manual.said).toEqual([ASK_TO_REPEAT["pt-BR"]]);
    answer(manual);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 2, p50Ms: 800, p90Ms: 3000, maxMs: 3000, toolTurns: 0, toolP50Ms: null, guardTurns: 1 }]);
  });

  it("L3b: if the engine forced the turn to close, assigns it to guardTurns regardless of marker timing", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l3b");
    // Early marker: the provider detected end of speech but did not answer before the guard finished the
    // turn.
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    expect(manual.callerTurnsClosed).toBe(1);
    harness.clock.advance(300);
    answer(manual);
    // Late marker: the transcript arrives after the guard closes the turn, as with Gemini, before the forced
    // reply.
    harness.clock.advance(5000);
    guardCloses(manual, harness.clock, harness.timers);
    expect(manual.callerTurnsClosed).toBe(2);
    turn(manual, harness.clock, 300);
    // Um turno de verdade.
    harness.clock.advance(5000);
    turn(manual, harness.clock, 700);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 700, p90Ms: 700, maxMs: 700, toolTurns: 0, toolP50Ms: null, guardTurns: 2 }]);
  });

  it("L3c: a forced turn close and repeat prompt on the same turn count only once", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l3c");
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    // The agent remains silent and the caller's late transcript arrives before the repeat request.
    manual.emit("callerTurnEnded", { source: "vad" });
    harness.clock.advance(AFTER_CLOSE_MS);
    expect(harness.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    expect(manual.said).toEqual([ASK_TO_REPEAT["pt-BR"]]);
    answer(manual);
    harness.clock.advance(5000);
    turn(manual, harness.clock, 700);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 700, p90Ms: 700, maxMs: 700, toolTurns: 0, toolP50Ms: null, guardTurns: 1 }]);
  });

  it("L6: when all turns were handled by the guard, records turns 0 and null maximums before call_ended", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l6");
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    harness.clock.advance(4000);
    answer(manual);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 0, p50Ms: null, p90Ms: null, maxMs: null, toolTurns: 0, toolP50Ms: null, guardTurns: 1 }]);
    const kinds = await kindsOf(app, callId);
    expect(kinds.indexOf("turn_latency")).toBe(kinds.indexOf("call_ended") - 1);
  });

  it("D: a measured turn followed by an end_call farewell excludes the farewell from guardTurns", async () => {
    // The engine reports the marker. With the goodbye in `guardActed`, the turn would count even without an
    // open marker.
    const { callId, manual, session, harness } = await answeredScene("latency-d-farewell", { engine: "manual", tools: ["end_call"] }, "inbound", { callerTurnSource: "vad" });
    turn(manual, harness.clock, 800);
    harness.clock.advance(5000);
    manual.emit("callerTurnEnded", { source: "vad" });
    manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "A cliente se despediu.", farewell: "Até logo!" } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    // O modelo fala a despedida.
    harness.clock.advance(400);
    answer(manual);
    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ endReason: "end_call" });
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 800, p90Ms: 800, maxMs: 800, toolTurns: 1, toolP50Ms: 400, guardTurns: 0 }]);
  });

  it("D: a measured turn followed by the duration-limit farewell excludes the farewell from guardTurns", async () => {
    const { callId, manual, session, harness } = await answeredScene("latency-d-ceiling", { engine: "manual", maxCallSeconds: 45 }, "inbound", { callerTurnSource: "vad" });
    turn(manual, harness.clock, 800);
    harness.clock.advance(5000);
    manual.emit("callerTurnEnded", { source: "vad" });
    expect(harness.timers.fire(45_000)).toBe(1);
    expect(manual.said).toEqual([expect.stringContaining("tempo máximo")]);
    harness.clock.advance(300);
    answer(manual);
    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ endReason: "max_duration" });
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 800, p90Ms: 800, maxMs: 800, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
  });

  it("L4: say for the recording notice on an outbound call closes no turn", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l4", { engine: "manual", greeting: "Bom dia." }, "outbound");
    await waitFor(() => manual.said.length === 1, "the recording notice");
    // The person who answered says "alô" before the recording notice starts. Only the notice plays.
    turn(manual, harness.clock, 200);
    harness.clock.advance(5000);
    turn(manual, harness.clock, 700);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 700, p90Ms: 700, maxMs: 700, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
  });

  it("emits no event without measured turns and does not close a turn for audio that never reached the transport", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-none");
    manual.emit("callerTurnEnded", { source: "vad" });
    transport.callerHangup();
    // The engine emits more audio after hang-up. It reaches no caller and does not count as a reply.
    harness.clock.advance(400);
    const sent = transport.sentBytes;
    answer(manual);
    expect(transport.sentBytes).toBe(sent);
    await session.done;
    expect(await latencyOf(callId)).toEqual([]);
    expect(await kindsOf(app, callId)).toContain("call_ended");
  });
});

describe("Gemini session resumption mid-call with a stub server", { timeout: 120_000 }, () => {
  let fake: Awaited<ReturnType<typeof startFakeProvider>>;
  afterEach(() => fake.stop());

  /** Use the real Gemini engine against a fake server, so the key is irrelevant. */
  async function geminiCall(label: string, tools: Tool[] = []) {
    fake = await startFakeProvider();
    const engine: VoiceEngine = {
      ...geminiLive,
      keyless: true,
      connect: (config) => geminiLive.connect(config, "chave-teste", { baseUrl: fake.url, model: "modelo-x" }),
    };
    const organizationId = await createOrganization(app, label);
    const agentId = await createAgent(app, organizationId, { engine: engine.id, tools: tools.map((tool) => tool.name) });
    await harness?.approvals.close();
    harness = await sessionHarness(app, [engine]);
    for (const tool of tools) harness.deps.tools.set(tool.name, tool);
    const callId = await createCall(app, organizationId, agentId, harness.clock.now(), "inbound");
    const transport = manualTransport();
    const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
    await fake.waitFor((message) => "setup" in message);
    fake.send({ setupComplete: {} });
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    return { callId, agentId, transport, session };
  }

  it("on goAway, reconnects with the handle, continues the call, records engine_resumed, and sums usage across connections", async () => {
    const { callId, agentId, transport, session } = await geminiCall("gemini-resume");
    fake.send({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
    fake.send({ usageMetadata: { promptTokenCount: 1000, responseTokenCount: 500 } });
    await waitFor(async () => (await ledgerOf(app, callId)).length === 1, "the first connection usage");
    fake.send({ goAway: { timeLeft: "5s" } });

    const setup = await fake.waitFor((message) => "setup" in message);
    expect((setup.setup as Record<string, unknown>).sessionResumption).toEqual({ handle: "h-1" });
    fake.send({ setupComplete: {} });
    await waitFor(async () => (await kindsOf(app, callId)).includes("engine_resumed"), "the resumption event");
    expect((await eventsOf(app, callId)).find((event) => event.kind === "engine_resumed")?.payload).toEqual({ engine: "gemini-live" });

    // The call continues over the new connection. Agent speech reaches the caller and usage counts.
    fake.send({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(960).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
    await waitFor(() => transport.sentBytes > 0, "the agent audio over the new connection");
    fake.send({ usageMetadata: { promptTokenCount: 2000, responseTokenCount: 100 } });
    await waitFor(async () => (await ledgerOf(app, callId)).length === 2, "the second connection usage");
    expect((await callOf(app, callId)).status).toBe("in_progress");

    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    const kinds = await kindsOf(app, callId);
    expect(kinds).not.toContain("engine_failed");
    expect(kinds.filter((kind) => kind === "engine_resumed")).toHaveLength(1);
    const ledger = await ledgerOf(app, callId);
    expect(ledger.every((row) => row.engine === "gemini-live" && row.agent_id === agentId)).toBe(true);
    expect(ledger.reduce((sum, row) => sum + row.input_tokens, 0)).toBe(3000);
    expect(ledger.reduce((sum, row) => sum + row.output_tokens, 0)).toBe(600);
  });

  it("measures Gemini turn latency from caller transcription and marks the value approximate", async () => {
    const { callId, transport, session } = await geminiCall("gemini-latency");
    fake.send({ serverContent: { inputTranscription: { text: "quero remarcar" } } });
    fake.send({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(960).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
    await waitFor(() => transport.sentBytes > 0, "the agent audio");
    transport.callerHangup();
    await session.done;
    const latency = (await eventsOf(app, callId)).filter((event) => event.kind === "turn_latency").map((event) => event.payload);
    expect(latency).toEqual([{ engine: "gemini-live", source: "transcript", turns: 1, p50Ms: 0, p90Ms: 0, maxMs: 0, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
  });

  it("when resumption is rejected after goAway, continues on the old connection, then emits engine_failed without engine_resumed when it closes", async () => {
    const { callId, transport, session } = await geminiCall("gemini-resume-refused");
    fake.send({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
    fake.send({ goAway: { timeLeft: "10s" } });
    await fake.waitFor((message) => "setup" in message);
    // The caller speaks during reconnection. On refusal, buffered audio goes over the previous connection.
    transport.callerAudio(100, 1000);
    fake.refuse(1008, "session not found");
    const audio = await fake.waitFor((message) => JSON.stringify(message).includes('"audio":{"data"'));
    expect(fake.connectionOf(audio)).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await callOf(app, callId)).status).toBe("in_progress");
    expect(await kindsOf(app, callId)).not.toContain("engine_failed");

    // The provider closes the old connection once its deadline expires. The call then drops as before.
    fake.drop(0);
    expect(await session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const kinds = await kindsOf(app, callId);
    expect(kinds).toContain("engine_failed");
    expect(kinds).not.toContain("engine_resumed");
    expect(fake.connections()).toBe(2);
  });

  /** A tool that finishes only when the test releases it and reports whether its `signal` was aborted. */
  function slowTool() {
    const finish = new Map<string, () => void>();
    const aborted = new Map<string, boolean>();
    const tool: Tool<{ ref: string }> = {
      name: "consulta_lenta",
      description: "Consulta demorada (teste).",
      parameters: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
      inputSchema: z.object({ ref: z.string() }),
      run: (input, ctx) =>
        new Promise((resolve) => {
          ctx.signal?.addEventListener("abort", () => aborted.set(input.ref, true), { once: true });
          finish.set(input.ref, () => resolve({ ok: true, message: `Consulta ${input.ref} pronta.` }));
        }),
    };
    return { tool: tool as Tool, finish, aborted };
  }

  it("toolCallCancellation aborts the slow call's signal, suppresses its result, and records tool_cancelled; the other outstanding call still returns its result", async () => {
    const slow = slowTool();
    const { callId, transport, session } = await geminiCall("gemini-tool-cancel", [slow.tool]);
    fake.send({ toolCall: { functionCalls: [{ id: "fc-1", name: "consulta_lenta", args: { ref: "a" } }, { id: "fc-2", name: "consulta_lenta", args: { ref: "b" } }] } });
    await waitFor(() => slow.finish.size === 2, "both slow tools to start");
    fake.send({ toolCallCancellation: { ids: ["fc-2"] } });
    await waitFor(async () => (await kindsOf(app, callId)).includes("tool_cancelled"), "the cancellation event");
    expect(slow.aborted.get("b")).toBe(true);
    expect(slow.aborted.get("a")).toBeUndefined();

    // The canceled tool finishes later. Record its effect without returning a result.
    slow.finish.get("b")?.();
    await waitFor(async () => (await eventsOf(app, callId)).filter((event) => event.kind === "tool_result").length === 1, "the cancelled tool result to be recorded");
    slow.finish.get("a")?.();
    const response = await fake.waitFor((message) => "toolResponse" in message);
    expect(JSON.stringify(response)).toContain('"id":"fc-1"');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.hasUnread((message) => "toolResponse" in message)).toBe(false);

    const events = await eventsOf(app, callId);
    expect(events.filter((event) => event.kind === "tool_cancelled").map((event) => event.payload)).toEqual([{ name: "consulta_lenta" }]);
    expect(events.filter((event) => event.kind === "tool_result").map((event) => event.payload)).toEqual([
      expect.objectContaining({ name: "consulta_lenta", ok: true, message: "Consulta b pronta." }),
      expect.objectContaining({ name: "consulta_lenta", ok: true, message: "Consulta a pronta." }),
    ]);
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });

  it("toolCallCancellation for a tool call that already returned writes nothing", async () => {
    const slow = slowTool();
    const { callId, transport, session } = await geminiCall("gemini-tool-cancel-late", [slow.tool]);
    fake.send({ toolCall: { functionCalls: [{ id: "fc-1", name: "consulta_lenta", args: { ref: "a" } }] } });
    await waitFor(() => slow.finish.size === 1, "the slow tool to start");
    slow.finish.get("a")?.();
    await fake.waitFor((message) => "toolResponse" in message);
    fake.send({ toolCallCancellation: { ids: ["fc-1", "fc-desconhecida"] } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await kindsOf(app, callId)).not.toContain("tool_cancelled");
    transport.callerHangup();
    await session.done;
  });
});

describe("silence guard with an OpenAI engine stub", { timeout: 120_000 }, () => {
  let fake: Awaited<ReturnType<typeof startFakeProvider>>;
  afterEach(() => fake.stop());

  /** Use the real OpenAI engine against a fake server, so the key is irrelevant. */
  async function openaiCall(label: string) {
    fake = await startFakeProvider();
    const engine: VoiceEngine = {
      ...openaiRealtime,
      keyless: true,
      connect: (config) => openaiRealtime.connect(config, "sk-teste", { baseUrl: fake.url, model: "modelo-x" }),
    };
    const organizationId = await createOrganization(app, label);
    const agentId = await createAgent(app, organizationId, { engine: engine.id });
    await harness?.approvals.close();
    harness = await sessionHarness(app, [engine]);
    const callId = await createCall(app, organizationId, agentId, harness.clock.now(), "inbound");
    const transport = manualTransport();
    const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
    await fake.waitFor((message) => message.type === "session.update");
    fake.send({ type: "session.updated", session: {} });
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    // The server answers and finishes the greeting, freeing the engine's utterance queue.
    await fake.waitFor((message) => message.type === "response.create");
    fake.send({ type: "response.created", response: {} });
    fake.send({ type: "response.done", response: {} });
    return { callId, transport, session, harness };
  }

  it("when the caller interrupts agent audio, the accompanying speech signal arms the guard", async () => {
    const { transport, session, harness } = await openaiCall("silence-guard-openai-interrupt");

    // The bridge gets 2 seconds of agent speech at once (μ-law 8 kHz, one byte per sample).
    fake.send({ type: "response.output_audio.delta", delta: Buffer.alloc(16_000, 0xff).toString("base64") });
    await waitFor(() => transport.sentBytes === 32_000, "the agent audio");
    // The caller interrupts. The engine reports interruption before speech onset. In the reverse order, the
    // still-open playback window would swallow speech onset.
    fake.send({ type: "input_audio_buffer.speech_started" });
    await waitFor(() => transport.cleared === 1, "the interruption");
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);

    transport.callerHangup();
    await session.done;
  });

  /** The caller speaks, the server closes the item, and the transcript arms the guard. */
  const callerSpeaks = async (harness: SessionHarness, item: string): Promise<void> => {
    fake.send({ type: "input_audio_buffer.speech_started" });
    fake.send({ type: "input_audio_buffer.speech_stopped" });
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: item });
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: item, delta: "Quero marcar uma consulta" });
    await waitFor(() => harness.timers.held().includes(AFTER_WORDS_MS), "the guard to arm on the caller words");
  };
  /** The server responds and the first audio reaches transport. */
  const serverAnswers = async (transport: ManualTransport): Promise<void> => {
    const sent = transport.sentBytes;
    fake.send({ type: "response.created", response: {} });
    fake.send({ type: "response.output_audio.delta", delta: Buffer.alloc(160, 0xff).toString("base64") });
    await waitFor(() => transport.sentBytes > sent, "the agent audio");
    fake.send({ type: "response.done", response: {} });
  };
  /**
   * Noise turn: the server sees speech start without an end event (no `speech_stopped` or closed item). At
   * 20 seconds (`WHILE_SPEAKING_MS`), the guard closes the turn, so the engine sends `commit` and requests a
   * reply. `stoppedAfter`: the server sends `speech_stopped` after the manual `commit`.
   */
  const noiseClosed = async (harness: SessionHarness, stoppedAfter: boolean): Promise<void> => {
    fake.send({ type: "input_audio_buffer.speech_started" });
    await waitFor(() => harness.timers.held().includes(WHILE_SPEAKING_MS), "the guard to arm on the noise");
    harness.clock.advance(WHILE_SPEAKING_MS);
    expect(harness.timers.fire(WHILE_SPEAKING_MS)).toBe(1);
    await fake.waitFor((message) => message.type === "input_audio_buffer.commit");
    if (stoppedAfter) fake.send({ type: "input_audio_buffer.speech_stopped" });
    harness.clock.advance(1000);
  };
  const noiseUnanswered = [{ action: "turn_closed", waitedMs: WHILE_SPEAKING_MS, words: false }];

  it("L3a: server closes the item and responds in 3000 ms, so the guard closes without engine action and counts the slow turn", async () => {
    const { callId, transport, session, harness } = await openaiCall("latency-openai-slow");
    await callerSpeaks(harness, "i1");
    harness.clock.advance(800);
    await serverAnswers(transport);
    harness.clock.advance(5000);
    await callerSpeaks(harness, "i2");
    // The server is slow. The guard finishes the turn and the engine sends nothing because the item is
    // already closed.
    harness.clock.advance(AFTER_WORDS_MS);
    expect(harness.timers.fire(AFTER_WORDS_MS)).toBe(1);
    harness.clock.advance(3000 - AFTER_WORDS_MS);
    await serverAnswers(transport);
    transport.callerHangup();
    await session.done;
    expect(fake.hasUnread((message) => message.type === "input_audio_buffer.commit")).toBe(false);
    const events = await eventsOf(app, callId);
    expect(events.filter((event) => event.kind === "caller_unanswered").map((event) => event.payload)).toEqual([{ action: "turn_closed", waitedMs: AFTER_WORDS_MS, words: true }]);
    expect(events.filter((event) => event.kind === "turn_latency").map((event) => event.payload)).toEqual([
      { engine: "openai-realtime", source: "vad", turns: 2, p50Ms: 800, p90Ms: 3000, maxMs: 3000, toolTurns: 0, toolP50Ms: null, guardTurns: 0 },
    ]);
  });

  for (const stoppedAfter of [false, true]) {
    it(`${stoppedAfter ? "A2" : "A1"}: a 800 ms turn and a noise turn closed by the guard${stoppedAfter ? ", with speech_stopped after commit" : ""}: 1 measured turns and guardTurns 1`, async () => {
      const { callId, transport, session, harness } = await openaiCall(`latency-openai-noise-${stoppedAfter ? "a2" : "a1"}`);
      await callerSpeaks(harness, "i1");
      harness.clock.advance(800);
      await serverAnswers(transport);
      harness.clock.advance(5000);
      await noiseClosed(harness, stoppedAfter);
      await serverAnswers(transport);
      transport.callerHangup();
      await session.done;
      const events = await eventsOf(app, callId);
      expect(events.filter((event) => event.kind === "caller_unanswered").map((event) => event.payload)).toEqual(noiseUnanswered);
      // The noise turn has no marker before `commit`. Measure from when the engine acted and treat any later
      // `speech_stopped` as the same turn. With 1 measured turn, its values are the maxima.
      expect(events.filter((event) => event.kind === "turn_latency").map((event) => event.payload)).toEqual([
        { engine: "openai-realtime", source: "vad", turns: 1, p50Ms: 800, p90Ms: 800, maxMs: 800, toolTurns: 0, toolP50Ms: null, guardTurns: 1 },
      ]);
    });
  }

  it("B: a noise-only call emits turn_latency with turns 0, guardTurns 1, and null maximums", async () => {
    const { callId, transport, session, harness } = await openaiCall("latency-openai-noise-only");
    await noiseClosed(harness, false);
    await serverAnswers(transport);
    transport.callerHangup();
    await session.done;
    const events = await eventsOf(app, callId);
    expect(events.filter((event) => event.kind === "caller_unanswered").map((event) => event.payload)).toEqual(noiseUnanswered);
    expect(events.filter((event) => event.kind === "turn_latency").map((event) => event.payload)).toEqual([
      { engine: "openai-realtime", source: "vad", turns: 0, p50Ms: null, p90Ms: null, maxMs: null, toolTurns: 0, toolP50Ms: null, guardTurns: 1 },
    ]);
  });

  it("if the server closes the item without responding, closeCallerTurn takes no action and the guard requests repetition after 8 s", async () => {
    const { callId, transport, session, harness } = await openaiCall("silence-guard-openai-stuck");

    fake.send({ type: "input_audio_buffer.speech_started" });
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: "i1" });
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", delta: "Quero marcar uma consulta" });
    await waitFor(() => harness.timers.held().includes(AFTER_WORDS_MS), "the guard to arm on the caller words");

    // `response.created` never arrives. The guard closes the turn and the engine sends nothing because the
    // server already closed the item.
    harness.clock.advance(AFTER_WORDS_MS);
    expect(harness.timers.fire(AFTER_WORDS_MS)).toBe(1);
    harness.clock.advance(AFTER_CLOSE_MS);
    expect(harness.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    // The engine reports that it is still responding because the item closed without a reply. Allow exactly
    // one extra deadline. Then request a reply anyway.
    harness.clock.advance(AFTER_CLOSE_MS);
    expect(harness.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    // The first commit or response message asks the caller to repeat, so the agent does not remain silent.
    const first = await fake.waitFor((message) => message.type === "input_audio_buffer.commit" || message.type === "response.create");
    expect(first).toMatchObject({ type: "response.create", response: { instructions: expect.stringContaining(ASK_TO_REPEAT["pt-BR"]) } });
    await waitFor(async () => (await kindsOf(app, callId)).filter((kind) => kind === "caller_unanswered").length === 2, "the guard events");
    const guardEvents = (await eventsOf(app, callId)).filter((event) => event.kind === "caller_unanswered");
    expect(guardEvents.map((event) => event.payload)).toEqual([
      { action: "turn_closed", waitedMs: AFTER_WORDS_MS, words: true },
      { action: "asked_to_repeat", waitedMs: AFTER_WORDS_MS + 2 * AFTER_CLOSE_MS, words: true },
    ]);

    transport.callerHangup();
    await session.done;
  });
});

describe("teclas do menu", { timeout: 120_000 }, () => {
  it("engine-requested send_dtmf reaches the transport and leaves an event", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start } = await scene("send-dtmf", { engine: "manual", tools: ["send_dtmf"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("toolCall", { id: "t1", name: "send_dtmf", args: { digits: "2#" } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect(manual.toolResults[0]?.result).toMatchObject({ ok: true, data: { digits: "2#" } });
    expect(transport.sentDtmf).toEqual(["2#"]);
    expect((await eventsOf(app, callId)).filter((event) => event.kind === "dtmf_sent")).toMatchObject([{ payload: { digits: "2#" } }]);

    transport.callerHangup();
    await session.done;
  });
});

describe("call caps", { timeout: 120_000 }, () => {
  it("the agent says farewell at the duration limit and ends the call with the reason", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("ceiling-duration", { engine: "manual", maxCallSeconds: 45, transferTo: "+5531988887777" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    expect(harness.timers.held()).toContain(45_000);
    expect(manual.said).toEqual([]);

    expect(harness.timers.fire(45_000)).toBe(1);
    expect(manual.said).toEqual([expect.stringContaining("tempo máximo")]);
    // During the goodbye, caller speech no longer reaches the engine and no tool runs.
    transport.callerAudio(100);
    expect(manual.audioBytes).toBe(0);
    manual.emit("toolCall", { id: "t9", name: "end_call", args: { reason: "x" } });
    await waitFor(() => manual.toolResults.length === 1, "the refused tool call");
    expect(manual.toolResults[0]?.result).toMatchObject({ ok: false });
    expect((await callOf(app, callId)).status).toBe("in_progress");

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "max_duration" });
    expect(await kindsOf(app, callId)).toEqual(["call_started", "call_answered", "recording_notice", "call_ended", "task_queued", "task_queued"]);
    expect((await eventsOf(app, callId))[3]?.payload).toMatchObject({ status: "completed", reason: "max_duration" });
    expect(transport.hangups).toBe(1);
    expect(transport.transferredTo).toBeNull();
    expect(harness.timers.held()).toEqual([]);
  });

  it("without a transfer number, reaching the cap sums usage increments, records the event, plays the farewell, and hangs up", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const { callId, agentId, transport, start, harness } = await scene("ceiling-cost", { engine: "manual", costCeilingCents: 150 }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // `usage` é incremento: 60 s + 30 s = 90 s a 100 centavos por minuto = 150 centavos.
    manual.emit("usage", { seconds: 60, inputTokens: 1000 });
    await waitFor(async () => (await callOf(app, callId)).cost_cents === 100, "the first cost");
    expect(manual.said).toEqual([]);
    manual.emit("usage", { seconds: 30, outputTokens: 500 });
    await waitFor(async () => (await kindsOf(app, callId)).includes("cost_ceiling_reached"), "the ceiling event");
    expect(manual.said).toEqual([expect.stringContaining("encerrar esta ligação")]);
    expect((await callOf(app, callId)).status).toBe("in_progress");
    // Still measure usage arriving during the goodbye without triggering the cap again.
    manual.emit("usage", { seconds: 6 });

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toEqual({ status: "completed", endReason: "cost_ceiling", costCents: 160 });
    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "call_answered", "recording_notice", "cost_ceiling_reached", "call_ended", "task_queued", "task_queued"]);
    expect(events[3]?.payload).toEqual({ costCents: 150, ceilingCents: 150 });
    expect(events[4]?.payload).toEqual({ status: "completed", reason: "cost_ceiling", costCents: 160, seconds: 96 });
    // The ledger records one row per measurement for the call's agent. The row sum is the call's cost.
    expect(await ledgerOf(app, callId)).toEqual([
      { engine: "manual", agent_id: agentId, seconds: 6, input_tokens: 0, output_tokens: 0, cost_cents: 10 },
      { engine: "manual", agent_id: agentId, seconds: 30, input_tokens: 0, output_tokens: 500, cost_cents: 50 },
      { engine: "manual", agent_id: agentId, seconds: 60, input_tokens: 1000, output_tokens: 0, cost_cents: 100 },
    ]);
    expect((await callOf(app, callId)).cost_cents).toBe(160);
    expect(transport.hangups).toBe(1);
  });

  it("with a transfer number, reaching the cap announces the transfer and transfers", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const { callId, transport, start, harness } = await scene("ceiling-cost-transfer", { engine: "manual", costCeilingCents: 100, transferTo: "+5531988887777" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    manual.emit("usage", { seconds: 61 });
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_started"), "the transfer to be announced");
    expect(manual.said).toEqual([expect.stringContaining("pessoa da equipe")]);
    harness.timers.fire(6000);
    expect(await session.done).toEqual({ status: "transferred", endReason: "cost_ceiling", costCents: 102 });
    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "call_answered", "recording_notice", "cost_ceiling_reached", "transfer_started", "call_ended", "task_queued", "task_queued"]);
    expect(events[4]?.payload).toEqual({ to: "+5531988887777", reason: "cost_ceiling" });
    expect(transport.transferredTo).toBe("+5531988887777");
  });

  it("a zero cost cap means unlimited", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const { callId, transport, start } = await scene("ceiling-zero", { engine: "manual", costCeilingCents: 0 }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    manual.emit("usage", { seconds: 600 });
    await waitFor(async () => (await callOf(app, callId)).cost_cents === 1000, "the cost");
    expect(manual.said).toEqual([]);
    transport.callerHangup();
    await session.done;
    expect(await kindsOf(app, callId)).not.toContain("cost_ceiling_reached");
  });
});

describe("separate model used by the engine (sideUsage, section 3.4 of the independent 0.50.0 review)", { timeout: 120_000 }, () => {
  const sideLines = (callId: string) =>
    withSystem(app, (q) =>
      q.many<{ engine: string; model: string | null; agent_id: string | null; seconds: number; input_tokens: number; output_tokens: number; cost_cents: number; cost_estimated: boolean; cost_measured: boolean }>(
        "select engine, model, agent_id, seconds, input_tokens, output_tokens, cost_cents, cost_estimated, cost_measured from usage_ledger where call_id = $1 order by at, cost_cents",
        [callId],
      ),
    );
  // Price caller transcription at 60 cents per minute for a round total.
  const transcription = { model: "gpt-4o-mini-transcribe", pricing: { centsPerMinute: 60, checkedOn: "2030-05-10", source: "teste" } };

  it("adds the side model to the ledger, call cost, and spending cap", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const { callId, agentId, start, harness } = await scene("side-usage-ceiling", { engine: "manual", costCeilingCents: 150 }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("usage", { seconds: 60 });
    await waitFor(async () => (await callOf(app, callId)).cost_cents === 100, "the engine cost");
    expect(manual.said).toEqual([]);
    // With no provider usage, the engine estimates 60 seconds of audio at 60 cents per minute. Combined with
    // engine use, this exceeds the cap.
    manual.emit("sideUsage", { ...transcription, usage: { seconds: 60 }, estimated: true });
    await waitFor(async () => (await kindsOf(app, callId)).includes("cost_ceiling_reached"), "the ceiling event");
    expect(manual.said).toEqual([expect.stringContaining("encerrar esta ligação")]);

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toEqual({ status: "completed", endReason: "cost_ceiling", costCents: 160 });
    const events = await eventsOf(app, callId);
    expect(events.find((event) => event.kind === "cost_ceiling_reached")?.payload).toEqual({ costCents: 160, ceilingCents: 150 });
    // Call duration comes from the engine. Transcription heard the same audio and adds no time.
    expect(events.find((event) => event.kind === "call_ended")?.payload).toMatchObject({ costCents: 160, seconds: 60 });
    expect(await sideLines(callId)).toEqual([
      { engine: "manual", model: "gpt-4o-mini-transcribe", agent_id: agentId, seconds: 60, input_tokens: 0, output_tokens: 0, cost_cents: 60, cost_estimated: true, cost_measured: true },
      { engine: "manual", model: null, agent_id: agentId, seconds: 60, input_tokens: 0, output_tokens: 0, cost_cents: 100, cost_estimated: false, cost_measured: true },
    ]);
  });

  it("with token usage, measures cost and sums increments at the side model's rate", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const { callId, transport, start } = await scene("side-usage-tokens", { engine: "manual", costCeilingCents: 0 }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    // 1 million input tokens at 125 cents over two measurements. The first takes 63 cents rounded up, and
    // the second takes the remainder.
    const pricing = { centsPerMillionInputTokens: 125, centsPerMillionOutputTokens: 500, checkedOn: "2030-05-10", source: "teste" };
    manual.emit("sideUsage", { model: "gpt-4o-mini-transcribe", pricing, usage: { inputTokens: 500_000, outputTokens: 0 }, estimated: false });
    manual.emit("sideUsage", { model: "gpt-4o-mini-transcribe", pricing, usage: { inputTokens: 500_000, outputTokens: 0 }, estimated: false });
    await waitFor(async () => (await sideLines(callId)).length === 2, "the two lines");
    transport.callerHangup();
    expect(await session.done).toMatchObject({ costCents: 125 });
    const lines = await sideLines(callId);
    expect(lines.every((line) => line.model === "gpt-4o-mini-transcribe" && !line.cost_estimated && line.input_tokens === 500_000)).toBe(true);
    expect(lines.reduce((sum, line) => sum + line.cost_cents, 0)).toBe(125);
  });
});

describe("stopping a recording at the caller’s request", { timeout: 120_000 }, () => {
  const PEDIDO = "Por favor, não quero que essa conversa fique gravada.";
  const USER = "0c000000-0000-4000-8000-000000000003";

  /** A call with recording enabled or disabled, ready for the request. */
  async function chamada(label: string, recording: boolean) {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene(label, { engine: "manual", greeting: "Bom dia.", tools: ["stop_recording"] }, manual);
    if (recording) await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession(
      { ...made.harness.deps, recordingsDir: dir },
      { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport },
    );
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    return { dir, manual, made, session, file: recordingPath(dir, made.organizationId, made.callId) };
  }

  /** `callOf` selects fixed columns without the stop fields, so query those directly. */
  async function paradaDaChamada(callId: string) {
    return withSystem(app, (q) =>
      q.one<{ recording_paused_by: string | null; recording_pause_reason: string | null; recording_paused_at: Date | null }>(
        "select recording_paused_by, recording_pause_reason, recording_paused_at from calls where id = $1",
        [callId],
      ),
    );
  }

  it("when asked, stops recording and keeps the request in the file without including it in tool arguments", async () => {
    const { dir, manual, made, session, file } = await chamada("recording-agent-stop", true);

    made.transport.callerAudio(200); // a fala em que a pessoa pediu
    await new Promise((resolve) => setTimeout(resolve, 120)); // Let the frame reach the recorder.
    manual.emit("toolCall", { id: "t1", name: "stop_recording", args: { reason: PEDIDO } });

    await waitFor(async () => manual.toolResults.length > 0, "o resultado da ferramenta");
    expect(manual.toolResults.at(-1)?.result).toMatchObject({ ok: true, data: { recording: "stopped" } });
    expect(await paradaDaChamada(made.callId)).toMatchObject({ recording_paused_by: "agent", recording_pause_reason: PEDIDO, recording_paused_at: expect.any(Date) });
    const events = await eventsOf(app, made.callId);
    expect(events.find((event) => event.kind === "recording_paused")?.payload).toEqual({ by: "agent", reason: PEDIDO });
    expect(events.find((event) => event.kind === "tool_called")?.payload).toEqual({ name: "stop_recording", args: { omitted: "personal_text" } });

    // A second stop request adds no record because recording already stopped.
    manual.emit("toolCall", { id: "t2", name: "stop_recording", args: { reason: PEDIDO } });
    await waitFor(async () => manual.toolResults.length > 1, "o segundo resultado");
    expect(manual.toolResults.at(-1)?.result).toMatchObject({ ok: true, data: { recording: "already_stopped" } });

    made.transport.callerAudio(100); // utterance spoken after the request: exclude it from the file
    made.transport.callerHangup();
    await session.done;
    expect((await kindsOf(app, made.callId)).filter((kind) => kind === "recording_paused")).toHaveLength(1);

    // 8 kHz, 16 bits, dois canais: 32 bytes por milissegundo de áudio.
    const wav = await readFile(file);
    const audio = wav.length - 44;
    expect(audio).toBeGreaterThan(200 * 32 * 0.8); // Verify that the request utterance (200 ms) was recorded.
    expect(audio).toBeLessThan(300 * 32 * 0.9); // exclude the 100 ms spoken after recording stopped
    await rm(dir, { recursive: true, force: true });
  });

  it("with recording off, tells the agent the call is not being recorded and writes no stop event", async () => {
    const { dir, manual, made, session } = await chamada("recording-agent-off", false);

    manual.emit("toolCall", { id: "t1", name: "stop_recording", args: { reason: PEDIDO } });
    await waitFor(async () => manual.toolResults.length > 0, "o resultado da ferramenta");

    const result = manual.toolResults.at(-1)?.result as { ok: boolean; message: string; data: unknown };
    expect(result).toMatchObject({ ok: true, data: { recording: "not_recording" } });
    expect(result.message).toContain("not being recorded");
    expect(result.message).not.toContain("ficou registrado");
    made.transport.callerHangup();
    await session.done;
    expect(await kindsOf(app, made.callId)).not.toContain("recording_paused");
    expect(await paradaDaChamada(made.callId)).toEqual({ recording_paused_by: null, recording_pause_reason: null, recording_paused_at: null });
    await rm(dir, { recursive: true, force: true });
  });

  it("a dashboard request made while the file is opening waits for it and then stops recording", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-stop-while-opening", { engine: "manual", greeting: "Bom dia.", tools: ["stop_recording"] }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession(
      { ...made.harness.deps, recordingsDir: dir },
      { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport },
    );
    // The session is visible to the panel before the file opens. Without waiting, the request would return
    // "não está gravando" and recording would start afterward.
    expect(await session.stopRecording(USER, "não quero ser gravado")).toBe("stopped");
    expect(await paradaDaChamada(made.callId)).toMatchObject({ recording_paused_by: "human", recording_pause_reason: "não quero ser gravado" });
    made.transport.callerHangup();
    await session.done;
    await rm(dir, { recursive: true, force: true });
  });

  it("stops on a dashboard request and records the requester, or reports that no recording was active", async () => {
    const recorded = await chamada("recording-human-stop", true);
    recorded.made.transport.callerAudio(200);
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(await recorded.session.stopRecording(USER, null)).toBe("stopped");
    expect(await paradaDaChamada(recorded.made.callId)).toMatchObject({ recording_paused_by: "human", recording_pause_reason: null });
    expect((await eventsOf(app, recorded.made.callId)).find((event) => event.kind === "recording_paused")?.payload).toEqual({ by: "human", userId: USER });
    expect(await recorded.session.stopRecording(USER, "de novo")).toBe("already_stopped");
    recorded.made.transport.callerHangup();
    await recorded.session.done;
    expect((await readFile(recorded.file)).length).toBeGreaterThan(44);
    // An ended call accepts no further request.
    expect(await recorded.session.stopRecording(USER, null)).toBe("call_ended");
    await rm(recorded.dir, { recursive: true, force: true });

    const silent = await chamada("recording-human-off", false);
    expect(await silent.session.stopRecording(USER, "sem gravação")).toBe("not_recording");
    silent.made.transport.callerHangup();
    await silent.session.done;
    expect(await kindsOf(app, silent.made.callId)).not.toContain("recording_paused");
    expect(await paradaDaChamada(silent.made.callId)).toEqual({ recording_paused_by: null, recording_pause_reason: null, recording_paused_at: null });
    await rm(silent.dir, { recursive: true, force: true });
  });
});

describe("vocabulary echo in caller transcript (DESA-588) with an OpenAI engine stub", { timeout: 120_000 }, () => {
  let fake: Awaited<ReturnType<typeof startFakeProvider>>;
  afterEach(() => fake.stop());
  const ECHO = "Names and terms that may appear: Helena, Clínica Aurélia, botox, Dra. Camila Duarte.";

  it("records echo as `transcript_discarded` with `{ reason, words }` and no text, keeps transcription cost, and excludes the echo from summary and analysis", async () => {
    fake = await startFakeProvider();
    const engine: VoiceEngine = {
      ...openaiRealtime,
      keyless: true,
      connect: (config) => openaiRealtime.connect(config, "sk-teste", { baseUrl: fake.url, model: "modelo-x" }),
    };
    const organizationId = await createOrganization(app, "transcript-echo-discarded");
    const agentId = await createAgent(app, organizationId, { engine: engine.id, vocabulary: ["Helena", "Clínica Aurélia", "botox", "Dra. Camila Duarte"] });
    await harness?.approvals.close();
    harness = await sessionHarness(app, [engine]);
    const callId = await createCall(app, organizationId, agentId, harness.clock.now(), "inbound");
    const transport = manualTransport();
    const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
    const update = await fake.waitFor((message) => message.type === "session.update");
    expect(JSON.stringify(update)).toContain('"prompt":"Names and terms that may appear: Helena, Clínica Aurélia, botox, Dra. Camila Duarte."');
    fake.send({ type: "session.updated", session: {} });
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    const usage = { type: "tokens", total_tokens: 140, input_tokens: 120, output_tokens: 20 };
    fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", content_index: 0, transcript: ECHO, usage });
    fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "i2", content_index: 0, transcript: "Helena, botox?" });
    await waitFor(async () => (await kindsOf(app, callId)).includes("transcript_user"), "the real caller turn");
    transport.callerHangup();
    await session.done;

    const events = await eventsOf(app, callId);
    expect(events.filter((event) => event.kind === "transcript_discarded").map((event) => event.payload)).toEqual([{ reason: "echoed_vocabulary", words: 13 }]);
    expect(events.filter((event) => event.kind === "transcript_user").map((event) => event.payload)).toEqual([{ text: "Helena, botox?" }]);
    // Neither the discard event nor any other call event keeps the echoed text.
    expect(events.filter((event) => JSON.stringify(event.payload).includes("Names and terms"))).toEqual([]);

    // Transcribing the echo still costs money. Its transcription model appears in the ledger.
    const lines = await withSystem(app, (q) => q.many<{ model: string | null; input_tokens: number; output_tokens: number }>("select model, input_tokens, output_tokens from usage_ledger where call_id = $1 and model is not null order by at", [callId]));
    expect(lines).toContainEqual({ model: "gpt-4o-mini-transcribe", input_tokens: 120, output_tokens: 20 });

    // The summary and analysis both read only actual speech, as in the `summarize_call` and
    // `classify_call_outcome` queries.
    const read = await withSystem(app, (q) =>
      q.many<{ kind: string; text: string | null }>("select kind, payload->>'text' as text from call_events where call_id = $1 and kind in ('transcript_user', 'transcript_agent', 'tool_called') order by id", [callId]),
    );
    expect(read.filter((row) => row.kind === "transcript_user")).toEqual([{ kind: "transcript_user", text: "Helena, botox?" }]);
    expect(read.some((row) => row.text?.includes("Clínica Aurélia"))).toBe(false);
  });
});
