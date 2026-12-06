// A conversa sobre um transporte nas mãos do teste: falhas do motor (Review Focus 1 e 2), teto de
// duração e teto de custo.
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
  // Um teste pode montar mais de uma cena: a escuta de aprovações da anterior não fica aberta.
  await harness?.approvals.close();
  harness = await sessionHarness(app, manual ? [manual.engine] : [pricedSimulatedEngine(60)]);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now(), direction);
  const transport = manualTransport();
  const start = (): CallSession => startCallSession((harness as SessionHarness).deps, { organizationId, callId, agentId, transport });
  return { organizationId, agentId, callId, transport, start, harness };
}

const summaries = async (organizationId: string) => (await tasksOf(app, organizationId)).filter((task) => task.kind === "summarize_call");

describe("motor que cai no meio da chamada (Review Focus 1)", { timeout: 120_000 }, () => {
  const script: SimulatedScript = [{ say: "Só um momento." }, { fail: "OpenAI Realtime: the connection dropped (code 1006)" }];

  it("com número de transferência: evento engine_failed, aviso no painel, sinal para quem está na linha e transferência", async () => {
    const { organizationId, callId, transport, start } = await scene("engine-fail-transfer", { script, greeting: "Bom dia.", transferTo: "+5531988887777" });
    expect(await start().done).toEqual({ status: "transferred", endReason: "engine_failed", costCents: expect.any(Number) });

    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual([
      "call_started", "call_answered", "recording_notice", "transcript_agent", "transcript_agent", "engine_failed", "transfer_started", "call_ended", "task_queued", "task_queued",
    ]);
    expect(events[5]?.payload).toEqual({ engine: "simulated", error: "OpenAI Realtime: the connection dropped (code 1006)" });
    expect(events[6]?.payload).toEqual({ to: "+5531988887777", reason: "engine_failed" });
    expect(await callOf(app, callId)).toMatchObject({ status: "transferred", end_reason: "engine_failed" });

    // Quem está na linha não fica em silêncio: ouve o sinal de falha e é transferido.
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

  it("sem número de transferência: mesmo rastro, sinal e desligamento; a chamada termina como falha", async () => {
    const { organizationId, callId, transport, start } = await scene("engine-fail-hangup", { script });
    expect(await start().done).toMatchObject({ status: "failed", endReason: "engine_failed" });

    expect(await kindsOf(app, callId)).toEqual(["call_started", "call_answered", "recording_notice", "transcript_agent", "transcript_agent", "engine_failed", "call_ended", "task_queued", "task_queued"]);
    expect(await callOf(app, callId)).toMatchObject({ status: "failed", end_reason: "engine_failed", ended_at: expect.any(Date) });
    expect(transport.transferredTo).toBeNull();
    expect(transport.hangups).toBe(1);
    expect(transport.sentBytes).toBeGreaterThanOrEqual(failureTone().length);
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/The call ended because the agent has no transfer number/);
  });

  it("erro do motor que não fecha a sessão não derruba a chamada", async () => {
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

describe("motor sem chave ao atender (Review Focus 2)", { timeout: 120_000 }, () => {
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

  it("chave ausente: a chamada não fica muda; call_refused com o motivo, aviso dizendo o que configurar, sinal e desligamento", async () => {
    const manual = manualEngine();
    const { organizationId, callId, transport } = await refused("engine-no-key", manual);

    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "call_refused", "call_ended", "task_queued", "task_queued"]);
    expect(events[1]?.payload).toEqual({ reason: "engine_not_configured", engine: "manual", detail: "no API key is saved for this voice engine" });
    expect(await callOf(app, callId)).toMatchObject({ status: "refused", end_reason: "engine_not_configured", answered_at: null, ended_at: expect.any(Date) });
    // O motor nem foi chamado, e quem ligou ouviu o sinal antes de a ligação cair.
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

  it("chave que não decifra (cifrada com outra chave mestra): recusa do mesmo jeito, sem vazar o valor", async () => {
    const manual = manualEngine();
    const { callId } = await refused("engine-bad-cipher", manual, (organizationId) =>
      putSetting(app, organizationId, "engine.manual.api_key", encryptSecret("sk-segredo-123", Buffer.alloc(32, 7))),
    );
    const refusal = (await eventsOf(app, callId))[1];
    expect(refusal?.payload).toMatchObject({ reason: "engine_not_configured", detail: expect.stringContaining("cannot be read") });
    expect(JSON.stringify(await eventsOf(app, callId))).not.toContain("sk-segredo-123");
    expect(manual.configs).toEqual([]);
  });

  it("chave inválida (o provedor recusa a sessão): recusa com o que o provedor disse", async () => {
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
    // A chave existe e foi enviada: o aviso não manda cadastrá-la, manda conferir a conta e a chave no provedor.
    const notice = (await notificationsOf(app, organizationId))[0]?.body ?? "";
    expect(notice).toMatch(/rejected the session or could not be reached: .*code 401/);
    expect(notice).toMatch(/provider balance/);
    expect(notice).not.toMatch(/Cadastre/);
  });

  it("motor que não existe nesta instalação: recusa, e o aviso manda escolher outro motor, não cadastrar a chave", async () => {
    const { organizationId, callId } = await refused("engine-unknown", manualEngine({ id: "outro" }));
    expect((await eventsOf(app, callId))[1]?.payload).toMatchObject({ reason: "engine_not_configured", detail: 'the voice engine "manual" is not installed' });
    const notice = (await notificationsOf(app, organizationId))[0]?.body ?? "";
    expect(notice).toMatch(/is unavailable on this installation: .*Choose another voice engine/);
    expect(notice).not.toMatch(/Cadastre/);
  });

  it("com a chave cadastrada, o motor recebe a chave decifrada, as instruções, a voz, o idioma e as ferramentas do agente", async () => {
    const manual = manualEngine();
    const made = await scene("engine-with-key", { engine: "manual", instructions: "Você atende a clínica.", greeting: "Bom dia.", tools: ["end_call", "notify_human", "nao_existe"] }, manual);
    await putSetting(app, made.organizationId, "engine.manual.api_key", encryptSecret("sk-certa", secretKey));
    const session = made.start();
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("call_answered"), "the call to be answered");
    expect(manual.keys).toEqual(["sk-certa"]);
    expect(manual.configs).toMatchObject([{ instructions: "Você atende a clínica.", greeting: `${PORTUGUESE_RECORDING_NOTICE} Bom dia.`, language: "pt-BR" }]);
    expect(manual.configs[0]?.tools.map((tool) => tool.name)).toEqual(["end_call", "notify_human"]);
    expect(made.harness.logs.some((entry) => entry.message.includes("not installed") && entry.fields?.tool === "nao_existe")).toBe(true);

    // O áudio corre nos dois sentidos, e a interrupção descarta a fala pendente.
    made.transport.callerAudio(60);
    manual.emit("audio", Buffer.alloc(640));
    // Antes de descartar, o motor fica sabendo quanto da fala tocou, para cortar no histórico.
    made.transport.spoken = 20;
    let playedBeforeClear: number[] = [];
    made.transport.clearAudio = () => void ((made.transport.cleared += 1), (playedBeforeClear = [...manual.played]));
    manual.emit("interrupted");
    expect([manual.audioBytes, made.transport.sentBytes, made.transport.cleared]).toEqual([960, 640, 1]);
    expect(playedBeforeClear).toEqual([20]);

    // Ferramenta que o agente não tem habilitada: o modelo é avisado e fica o rastro.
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

  it("ferramenta instalada mas não ligada para o agente, com texto gigante: o tool_called grava a marca com o tamanho, nenhum pedaço do texto", async () => {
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

  it("ferramentas de agenda sem cliente não chegam ao motor, mesmo marcadas; com o cliente, chegam e respondem", async () => {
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

  it("offeredTools do contexto sai do que o motor recebeu no trecho: a agenda marcada mas sem cliente não entra", async () => {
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

  it("o vocabulário do agente chega ao motor; sem termos, chega a lista vazia", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("engine-vocabulary", { engine: "manual", vocabulary: ["Melgaço", "DeskVoice"] }, manual);
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(manual.configs[0]?.vocabulary).toEqual(["Melgaço", "DeskVoice"]);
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

  it("o ambiente do agente chega ao motor; sem escolha, chega normal", async () => {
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

  it("na ligação feita pelo agente a saudação não é falada: quem atende fala primeiro", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("engine-outbound", { engine: "manual", greeting: "Bom dia." }, manual, "outbound");
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(manual.configs[0]?.greeting).toBeUndefined();
    // Sem saudação, o aviso sai assim que a pessoa atende.
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    expect(manual.said).toEqual([PORTUGUESE_RECORDING_NOTICE]);
    made.transport.callerHangup();
    await session.done;
    expect((await eventsOf(app, made.callId))[0]?.payload).toMatchObject({ direction: "outbound" });
  });
});

describe("provedor de IA que não responde", { timeout: 120_000 }, () => {
  it("connect que nunca volta: no prazo a chamada é recusada com evento, aviso de painel e sinal para quem está na linha", async () => {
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

  it("prazo do próprio motor (EngineTimeoutError): mesma recusa, com o que o motor disse", async () => {
    const manual = manualEngine({ keyless: true, connectError: new EngineTimeoutError("Gemini Live: o provedor não confirmou a sessão em 10 s") });
    const { callId, transport, start, harness } = await scene("engine-timeout", { engine: "manual" }, manual);
    expect(await start().done).toMatchObject({ status: "refused", endReason: "engine_not_responding" });
    expect((await eventsOf(app, callId))[1]?.payload).toMatchObject({ reason: "engine_not_responding", detail: expect.stringContaining("não confirmou a sessão em 10 s") });
    expect(transport.sentBytes).toBe(failureTone().length);
    // O prazo da conversa foi cancelado: nada fica armado.
    expect(harness.timers.held()).toEqual([]);
  });
});

describe("aviso de gravação", { timeout: 120_000 }, () => {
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

  it("instalação sem ajuste: fala o texto padrão, antes da saudação, e o evento vem entre o atendimento e a primeira fala", async () => {
    const { manual, events } = await answered("notice-default");
    expect(manual.configs[0]?.greeting).toBe(`${PORTUGUESE_RECORDING_NOTICE} Clínica Bem Viver, bom dia.`);
    expect(manual.said).toEqual([]);
    expect(events.slice(0, 4).map((event) => event.kind)).toEqual(["call_started", "call_answered", "recording_notice", "transcript_agent"]);
    expect(events[2]?.payload).toEqual({ text: PORTUGUESE_RECORDING_NOTICE });
    expect(PORTUGUESE_RECORDING_NOTICE).toBe("Esta ligação é atendida por uma assistente virtual e a conversa fica registrada.");
  });

  it("o texto do operador substitui o padrão", async () => {
    const { manual, events } = await answered("notice-operator", `  ${OPERATOR_TEXT}  `);
    expect(manual.configs[0]?.greeting).toBe(`${OPERATOR_TEXT} Clínica Bem Viver, bom dia.`);
    expect(events[2]).toEqual({ kind: "recording_notice", payload: { text: OPERATOR_TEXT } });
  });

  it("texto em branco, ou que não é texto, volta ao padrão: o aviso nunca falta", async () => {
    for (const [index, blank] of ["", "   ", null, 42].entries()) {
      const { manual, events } = await answered(`notice-blank-${index}`, blank);
      expect(manual.configs[0]?.greeting, JSON.stringify(blank)).toBe(`${PORTUGUESE_RECORDING_NOTICE} Clínica Bem Viver, bom dia.`);
      expect(events[2]).toEqual({ kind: "recording_notice", payload: { text: PORTUGUESE_RECORDING_NOTICE } });
    }
  });

  it("agente sem saudação: a abertura é só o aviso", async () => {
    const manual = manualEngine({ keyless: true });
    const made = await scene("notice-no-greeting", { engine: "manual" }, manual);
    const session = made.start();
    await waitFor(() => manual.configs.length === 1, "the engine to connect");
    expect(manual.configs[0]?.greeting).toBe(PORTUGUESE_RECORDING_NOTICE);
    made.transport.callerHangup();
    await session.done;
  });

  it("chamada de saída também avisa: sem saudação, o aviso sai por say assim que a pessoa atende", async () => {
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

describe("gravação do áudio, por organização (registro 0016)", { timeout: 120_000 }, () => {
  /** Uma chamada curta com fala dos dois lados, e onde a gravação dela ficaria. */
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

  it("desligada de fábrica: sem a chave, ou com outro valor que não true, nada é gravado", async () => {
    for (const [index, value] of [undefined, false, "true", 1].entries()) {
      const { dir, cleanup } = await talk(`recording-off-${index}`, value);
      expect(await readdir(dir), JSON.stringify(value)).toEqual([]);
      await cleanup();
    }
  });

  it("ligada na organização: a chamada vira um WAV estéreo na pasta dela", async () => {
    const { file, callId, cleanup } = await talk("recording-on", true);
    const wav = await readFile(file);
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    expect(await readdir(path.dirname(file))).toEqual([path.basename(file)]); // sem .part
    expect(await kindsOf(app, callId)).not.toContain("recording_skipped");
    expect(await kindsOf(app, callId)).not.toContain("recording_failed");
    await cleanup();
  });

  it("quem ligou desliga com fala na fila: o que não tocou não entra na gravação (issue #109)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-cut-at-end", { engine: "manual", greeting: "Bom dia." }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession({ ...made.harness.deps, recordingsDir: dir }, { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    // O motor manda 20 s de fala de uma vez, mais rápido que o tempo real; a ligação cai aos 5 s.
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

  it("o agente encerra com fala na fila: a gravação guarda a fala inteira, que o transporte toca antes de desligar", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-agent-ends", { engine: "manual", greeting: "Bom dia.", tools: ["end_call"] }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession({ ...made.harness.deps, recordingsDir: dir }, { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");
    // 20 s de despedida de uma vez; o relógio anda 5 s e a ligação é encerrada pelo agente.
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

  it("o disco enche no meio da chamada: recording_failed na hora, a chamada segue e não sobra arquivo (issue #103)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-fails-midway", { engine: "manual", greeting: "Bom dia." }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession({ ...made.harness.deps, recordingsDir: dir }, { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport });
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("recording_notice"), "the notice event");

    // O `write` de todo arquivo de `fs/promises` passa a falhar como disco cheio.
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
      // A chamada segue: a fala de quem ligou ainda chega ao motor, e o agente ainda responde.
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
    expect(kinds.indexOf("recording_failed")).toBeLessThan(kinds.indexOf("call_ended")); // gravado na hora, não no fim
    expect(await callOf(app, made.callId)).toMatchObject({ status: "completed", end_reason: "caller_hangup" });
    expect(await readdir(path.dirname(recordingPath(dir, made.organizationId, made.callId)))).toEqual([]); // nem .wav, nem .part
    await rm(dir, { recursive: true, force: true });
  });

  it("sem espaço livre acima do piso: a chamada segue sem gravar, e a linha do tempo diz por quê", async () => {
    const { dir, callId, cleanup } = await talk("recording-low-disk", true, Number.MAX_SAFE_INTEGER);
    expect(await readdir(dir)).toEqual([]);
    const events = await eventsOf(app, callId);
    const skipped = events.find((event) => event.kind === "recording_skipped");
    expect(skipped?.payload).toEqual({ reason: "low_disk", freeBytes: expect.any(Number), minFreeBytes: Number.MAX_SAFE_INTEGER });
    // A conversa aconteceu e terminou como qualquer outra.
    expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(["call_answered", "recording_notice", "call_ended"]));
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "caller_hangup" });
    await cleanup();
  });
});

describe("encerrar com despedida", { timeout: 120_000 }, () => {
  it("end_call com farewell: o modelo recebe a despedida para falar uma vez, e só depois a ligação cai", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("end-farewell", { engine: "manual", tools: ["end_call"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "A cliente se despediu.", farewell: "Foi um prazer, Jéssica! Tenha um ótimo dia." } });
    // A despedida vai no resultado da ferramenta, e o modelo a fala uma vez só: o sistema não a pede de novo.
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    expect(manual.toolResults[0]?.result).toMatchObject({ ok: true, message: expect.stringContaining('"Foi um prazer, Jéssica! Tenha um ótimo dia."') });
    expect(manual.said).toEqual([]);
    // Ainda falando a despedida: a ligação não caiu.
    expect(transport.hangups).toBe(0);
    expect((await callOf(app, callId)).status).toBe("in_progress");

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "end_call" });
    expect(transport.hangups).toBe(1);
  });
});

describe("guarda contra o silêncio (antipadrão 15)", { timeout: 120_000 }, () => {
  it("quem ligou fala e o agente fica calado: fecha o turno, pede para repetir e grava caller_unanswered com o payload do contrato", async () => {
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

    // O agente responde: a guarda desarma e nada mais acontece.
    manual.emit("callerActivity", { words: false });
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);
    manual.emit("audio", Buffer.alloc(320));
    expect(harness.timers.held()).not.toContain(WHILE_SPEAKING_MS);

    // Este `callerActivity` cai dentro da janela do áudio de 20 ms logo acima, então a guarda não
    // arma: estas linhas conferem só que desligar encerra a sessão sem prazo pendurado e sem fechar
    // outro turno. Não cobrem a S16 (`finish` sem `guard.stop()`): quem cobre é o teste "quem
    // ligou desliga com a guarda armada", mais abaixo.
    manual.emit("callerActivity", { words: true });
    transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    expect(harness.timers.held()).toEqual([]);
    expect(manual.callerTurnsClosed).toBe(1);
  });
});

describe("guarda contra o silêncio: o fim da fala visto pelo VAD (DESA-586)", { timeout: 120_000 }, () => {
  it("T7, a ligação passa o fim da fala do VAD à guarda: fecha 2,5 s depois dele, e o fim por transcrição não muda nada", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard-vad-stopped", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // Fala longa, sem texto: o teto do ruído arma; aos 10 s o VAD vê o fim da fala.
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
    // O agente responde: a guarda desarma.
    manual.emit("audio", Buffer.alloc(320));
    await new Promise((resolve) => setImmediate(resolve));

    // O mesmo turno com o fim por transcrição (Gemini): o teto segue armado e fecha aos 20 s.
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

describe("guarda contra o silêncio: ferramenta e despedida", { timeout: 120_000 }, () => {
  it("aprovação em espera: a guarda não age durante a espera, e volta a agir depois que a ferramenta acaba", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard-approval", { engine: "manual", tools: ["request_approval"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("toolCall", { id: "t1", name: "request_approval", args: { question: "Posso dar 10% de desconto?", context: "Cliente antiga." } });
    const approval = await waitFor(async () => (await approvalsOf(app, callId)).find((candidate) => candidate.status === "pending"), "the approval to wait for the panel");
    // Quem ligou fala enquanto o responsável decide: a guarda não arma.
    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);

    await decideApproval(app, approval.id, "approved", harness.clock.now());
    await waitFor(async () => manual.toolResults.length === 1, "the tool result");
    // Acabada a ferramenta, a guarda volta: sem isto, ela morreria pelo resto da chamada.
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

  it("depois do end_call, a guarda não fecha turno nem pede para repetir durante a despedida", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, start, harness } = await scene("silence-guard-farewell", { engine: "manual", tools: ["end_call"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "Fim.", farewell: "Até logo." } });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    await new Promise((resolve) => setImmediate(resolve)); // a ferramenta termina de vez (toolFinished)
    // Quem ligou ainda fala durante a despedida: a guarda está parada, nada arma.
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

describe("ainda está aí? (item 9 da segunda leva Vapi)", { timeout: 120_000 }, () => {
  it("a ligação calada: pergunta, pergunta de novo, se despede e termina com caller_silent, três caller_idle antes de call_ended", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // A saudação: 20 ms de fala. O relógio conta do fim dela.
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

    // A despedida toca, e a ligação cai depois dela.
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

  it("com a chave do agente desligada (decisão B): 40 s calado, o agente não pergunta nem encerra, e a ligação segue", async () => {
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

  it("quem ligou faz qualquer som entre um lembrete e outro: volta ao zero e a ligação segue", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle-reset", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("audio", Buffer.alloc(320));
    harness.clock.advance(20 + IDLE_FIRST_MS);
    harness.timers.fire(20 + IDLE_FIRST_MS);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"]]);
    // Início de fala sem texto: a pessoa está na linha. O segundo lembrete não vem.
    manual.emit("callerActivity", { words: false });
    expect(harness.timers.held()).not.toContain(IDLE_SECOND_MS);
    await waitFor(async () => (await kindsOf(app, callId)).includes("caller_idle"), "the first caller_idle");
    expect((await kindsOf(app, callId)).filter((kind) => kind === "caller_idle")).toHaveLength(1);

    transport.callerHangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
  });

  it("quem ligou interrompe o lembrete: a guarda volta ao zero, e o lembrete interrompido não conta como dito", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle-interrupted", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("audio", Buffer.alloc(320));
    harness.clock.advance(20 + IDLE_FIRST_MS);
    expect(harness.timers.fire(20 + IDLE_FIRST_MS)).toBe(1);
    expect(manual.said).toEqual([IDLE_ASK["pt-BR"]]);
    // O lembrete começa a tocar (1 s), e quem ligou fala por cima: só o `interrupted`, sem `callerActivity`.
    manual.emit("audio", Buffer.alloc(320 * 50));
    expect(harness.timers.held()).toContain(1000 + IDLE_SECOND_MS);
    manual.emit("interrupted");
    // Nada armado: a guarda espera a próxima fala do agente.
    expect(harness.timers.held()).not.toContain(1000 + IDLE_SECOND_MS);
    expect(harness.timers.held()).not.toContain(IDLE_SECOND_MS);

    // O agente responde (20 ms) e quem ligou fica calado: a guarda recomeça do primeiro lembrete.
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

  it("aprovação em espera e 40 s de silêncio: a guarda não pergunta nem encerra; decidida, volta a contar", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("caller-idle-approval", { engine: "manual", tools: ["request_approval"] }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("audio", Buffer.alloc(320));
    manual.emit("toolCall", { id: "t1", name: "request_approval", args: { question: "Posso dar 10% de desconto?", context: "Cliente antiga." } });
    const approval = await waitFor(async () => (await approvalsOf(app, callId)).find((candidate) => candidate.status === "pending"), "the approval to wait for the panel");
    // O agente avisa que vai consultar (fala durante a ferramenta) e a pessoa espera calada por 40 s.
    manual.emit("audio", Buffer.alloc(320 * 50));
    harness.clock.advance(40_000);
    const toolSaid = [...manual.said];
    for (const delay of new Set(harness.timers.held())) if (delay <= 40_000) harness.timers.fire(delay);
    // Só a frase da própria ferramenta ("um instante"), dita antes do silêncio.
    expect(manual.said).toEqual(toolSaid);
    expect(manual.said).not.toContain(IDLE_ASK["pt-BR"]);
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
    expect((await callOf(app, callId)).status).toBe("in_progress");

    await decideApproval(app, approval.id, "approved", harness.clock.now());
    await waitFor(async () => manual.toolResults.length === 1, "the tool result");
    // Acabada a ferramenta, o relógio recomeça do zero: sem isto, a guarda morreria pelo resto da chamada.
    await waitFor(async () => harness.timers.held().includes(IDLE_FIRST_MS), "the guard to count again");

    transport.callerHangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
    expect(await kindsOf(app, callId)).not.toContain("caller_idle");
  });
});

describe("guarda contra o silêncio: a janela do áudio e o desligar", { timeout: 120_000 }, () => {
  it("pedaços pequenos de áudio somam o tempo de tocar, e a interrupção solta a janela na hora", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("silence-guard-window", { engine: "manual" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // Cem pedaços de 20 ms (320 bytes de PCM16 8 kHz) chegam juntos, como em produção: 2 s de fala
    // na fila da ponte. A janela é a soma deles, e não o tamanho do último.
    for (let piece = 0; piece < 100; piece++) manual.emit("audio", Buffer.alloc(320));
    harness.clock.advance(1990);
    // A transcrição atrasada da fala já respondida chega com o agente ainda tocando: não arma.
    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);
    // Tocados os 2 s, texto de quem ligou é fala nova: arma.
    harness.clock.advance(20);
    manual.emit("callerActivity", { words: true });
    expect(harness.timers.held()).toContain(AFTER_WORDS_MS);

    // O agente responde com mais 2 s, e quem ligou fala por cima: o resto é descartado, e o sinal de
    // fala logo depois da interrupção arma a guarda, sem esperar a fala descartada "tocar".
    for (let piece = 0; piece < 100; piece++) manual.emit("audio", Buffer.alloc(320));
    expect(harness.timers.held()).not.toContain(AFTER_WORDS_MS);
    manual.emit("interrupted");
    manual.emit("callerActivity", { words: false });
    expect(transport.cleared).toBe(1);
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);

    transport.callerHangup();
    await session.done;
  });

  it("quem ligou desliga com a guarda armada: nenhum prazo dela fica pendurado", async () => {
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

describe("latência por turno (item 6 da segunda leva Vapi)", { timeout: 120_000 }, () => {
  /** Uma resposta do agente: dois pedaços de 20 ms. Só o primeiro fecha o turno. */
  const answer = (manual: ManualEngine): void => {
    manual.emit("audio", Buffer.alloc(320));
    manual.emit("audio", Buffer.alloc(320));
  };
  /** Um turno: quem ligou termina, o relógio anda `ms`, o agente responde. */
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

  it("L1: três turnos de 400, 800 e 1200 ms viram um evento só, antes de call_ended, com p50 800 e máximo 1200", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l1");
    turn(manual, harness.clock, 400);
    turn(manual, harness.clock, 1200);
    turn(manual, harness.clock, 800);
    // O áudio que continua a mesma resposta, sem marco novo, não abre turno.
    harness.clock.advance(5000);
    answer(manual);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 3, p50Ms: 800, p90Ms: 1200, maxMs: 1200, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
    const kinds = await kindsOf(app, callId);
    expect(kinds.indexOf("turn_latency")).toBe(kinds.indexOf("call_ended") - 1);
  });

  it("vale o último marco antes da resposta, e a interrupção apaga o marco de antes", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-last-mark");
    manual.emit("callerTurnEnded", { source: "vad" });
    harness.clock.advance(3000);
    turn(manual, harness.clock, 500);
    // Quem ligou falou por cima depois de um marco: sem marco novo, a próxima fala não fecha turno.
    manual.emit("callerTurnEnded", { source: "vad" });
    manual.emit("interrupted");
    harness.clock.advance(2000);
    answer(manual);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 500, p90Ms: 500, maxMs: 500, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
  });

  it("L2: o turno em que uma ferramenta rodou vai para toolTurns, e não para turns, mesmo com a ferramenta começada antes do fim da fala", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l2", { engine: "manual", tools: ["request_approval"] });
    turn(manual, harness.clock, 600);
    // A ferramenta começa entre o fim da fala e a resposta.
    manual.emit("callerTurnEnded", { source: "vad" });
    manual.emit("toolCall", { id: "t1", name: "nao_instalada", args: {} });
    await waitFor(() => manual.toolResults.length === 1, "the tool result");
    harness.clock.advance(2500);
    answer(manual);
    // Quem ligou termina de falar e a aprovação começa: a ferramenta pede ao motor a fala de espera
    // (`ctx.say`). Ela toca, e não é resposta a ninguém: o turno aberto se perde, sem ir para
    // `toolTurns` (com ele, a fala de espera fecharia um turno de 300 ms) nem para `guardTurns`.
    manual.emit("callerTurnEnded", { source: "vad" });
    harness.clock.advance(300);
    manual.emit("toolCall", { id: "t2", name: "request_approval", args: { question: "Posso dar 10% de desconto?", context: "Cliente antiga." } });
    await waitFor(async () => (await approvalsOf(app, callId)).some((candidate) => candidate.status === "pending"), "the approval to wait");
    await waitFor(() => manual.said.length === 1, "the waiting speech");
    answer(manual);
    // A ferramenta já está em curso (aprovação em espera) quando quem ligou termina de falar.
    turn(manual, harness.clock, 900);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 600, p90Ms: 600, maxMs: 600, toolTurns: 2, toolP50Ms: 900, guardTurns: 0 }]);
  });

  /** A guarda fecha a vez de quem ligou: as palavras dela armam, e o prazo depois delas vence. */
  const guardCloses = (manual: ManualEngine, clock: SessionHarness["clock"], timers: SessionHarness["timers"]): void => {
    manual.emit("callerActivity", { words: true });
    clock.advance(AFTER_WORDS_MS);
    expect(timers.fire(AFTER_WORDS_MS)).toBe(1);
  };

  it("L3a: o motor diz que não agiu (o provedor já fechou a vez, só está lento): a resposta de 3000 ms entra na conta", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l3a");
    manual.closeCallerTurnResult = false;
    turn(manual, harness.clock, 800);
    harness.clock.advance(5000);
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    expect(manual.callerTurnsClosed).toBe(1);
    harness.clock.advance(3000 - AFTER_WORDS_MS);
    answer(manual);
    // Sem resposta nenhuma, a guarda pede para repetir: aí sim o turno sai, e conta em `guardTurns`.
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

  it("L3b: o motor agiu (fechou a vez à força): o turno sai da conta e vai para guardTurns, com o marco antes ou depois do fechamento", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l3b");
    // Marco antes: o provedor viu o fim da fala, mas não respondeu, e a guarda fechou o turno.
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    expect(manual.callerTurnsClosed).toBe(1);
    harness.clock.advance(300);
    answer(manual);
    // Marco depois: a transcrição chega depois do fechamento (como no Gemini), antes da resposta forçada.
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

  it("L3c: o fechamento que agiu e o pedido para repetir no mesmo turno contam uma vez só", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l3c");
    manual.emit("callerTurnEnded", { source: "vad" });
    guardCloses(manual, harness.clock, harness.timers);
    // O agente segue calado, e a transcrição atrasada de quem ligou chega antes do pedido.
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

  it("L6: a ligação só com turnos tirados pela guarda grava o evento com turns 0 e os máximos null, antes de call_ended", async () => {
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

  it("D: um turno medido e a despedida (end_call): a despedida não entra em guardTurns", async () => {
    // O motor declara o marco: com a despedida em `guardActed`, a vez contaria mesmo sem marco aberto.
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

  it("D: um turno medido e o teto de duração: a despedida do teto não entra em guardTurns", async () => {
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

  it("L4: o say do aviso de gravação (chamada de saída) não fecha turno nenhum", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-l4", { engine: "manual", greeting: "Bom dia." }, "outbound");
    await waitFor(() => manual.said.length === 1, "the recording notice");
    // Quem atendeu diz "alô" enquanto o aviso ainda não começou a tocar: o áudio é o do aviso.
    turn(manual, harness.clock, 200);
    harness.clock.advance(5000);
    turn(manual, harness.clock, 700);
    transport.callerHangup();
    await session.done;
    expect(await latencyOf(callId)).toEqual([{ engine: "manual", source: "vad", turns: 1, p50Ms: 700, p90Ms: 700, maxMs: 700, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
  });

  it("sem turno medido, nenhum evento; o áudio que não chega ao transporte (a ligação já terminando) não fecha turno", async () => {
    const { callId, transport, manual, session, harness } = await answeredScene("latency-none");
    manual.emit("callerTurnEnded", { source: "vad" });
    transport.callerHangup();
    // O motor ainda manda áudio depois do desligar: ele não sai para a linha, e não é resposta.
    harness.clock.advance(400);
    const sent = transport.sentBytes;
    answer(manual);
    expect(transport.sentBytes).toBe(sent);
    await session.done;
    expect(await latencyOf(callId)).toEqual([]);
    expect(await kindsOf(app, callId)).toContain("call_ended");
  });
});

describe("retomada do motor Gemini no meio da ligação (servidor falso)", { timeout: 120_000 }, () => {
  let fake: Awaited<ReturnType<typeof startFakeProvider>>;
  afterEach(() => fake.stop());

  /** O motor Gemini de verdade, falando com o servidor falso. A chave não importa: o servidor é nosso. */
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

  it("goAway: o motor reconecta com o handle, a ligação segue, engine_resumed na linha do tempo e o consumo das duas conexões somado", async () => {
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

    // A ligação segue pela conexão nova: a fala do agente chega a quem ligou, e o consumo dela conta.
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

  it("latência por turno no Gemini: o marco é a transcrição de quem ligou, e o evento diz que a medida é aproximada", async () => {
    const { callId, transport, session } = await geminiCall("gemini-latency");
    fake.send({ serverContent: { inputTranscription: { text: "quero remarcar" } } });
    fake.send({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(960).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
    await waitFor(() => transport.sentBytes > 0, "the agent audio");
    transport.callerHangup();
    await session.done;
    const latency = (await eventsOf(app, callId)).filter((event) => event.kind === "turn_latency").map((event) => event.payload);
    expect(latency).toEqual([{ engine: "gemini-live", source: "transcript", turns: 1, p50Ms: 0, p90Ms: 0, maxMs: 0, toolTurns: 0, toolP50Ms: null, guardTurns: 0 }]);
  });

  it("goAway e retomada recusada: a ligação segue pela conexão de antes, e quando ela fecha vem engine_failed, sem engine_resumed", async () => {
    const { callId, transport, session } = await geminiCall("gemini-resume-refused");
    fake.send({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
    fake.send({ goAway: { timeLeft: "10s" } });
    await fake.waitFor((message) => "setup" in message);
    // Quem ligou fala durante a troca; com a recusa, o áudio guardado vai pela conexão de antes.
    transport.callerAudio(100, 1000);
    fake.refuse(1008, "session not found");
    const audio = await fake.waitFor((message) => JSON.stringify(message).includes('"audio":{"data"'));
    expect(fake.connectionOf(audio)).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await callOf(app, callId)).status).toBe("in_progress");
    expect(await kindsOf(app, callId)).not.toContain("engine_failed");

    // O provedor fecha a de antes quando o prazo acaba: aí a ligação cai, como antes.
    fake.drop(0);
    expect(await session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const kinds = await kindsOf(app, callId);
    expect(kinds).toContain("engine_failed");
    expect(kinds).not.toContain("engine_resumed");
    expect(fake.connections()).toBe(2);
  });

  /** Uma ferramenta que só termina quando o teste manda, e diz se o `signal` dela foi abortado. */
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

  it("toolCallCancellation de uma ferramenta lenta: o resultado não vai ao motor, o signal é abortado e tool_cancelled entra na linha do tempo; a chamada ao lado, não cancelada, recebe o dela", async () => {
    const slow = slowTool();
    const { callId, transport, session } = await geminiCall("gemini-tool-cancel", [slow.tool]);
    fake.send({ toolCall: { functionCalls: [{ id: "fc-1", name: "consulta_lenta", args: { ref: "a" } }, { id: "fc-2", name: "consulta_lenta", args: { ref: "b" } }] } });
    await waitFor(() => slow.finish.size === 2, "both slow tools to start");
    fake.send({ toolCallCancellation: { ids: ["fc-2"] } });
    await waitFor(async () => (await kindsOf(app, callId)).includes("tool_cancelled"), "the cancellation event");
    expect(slow.aborted.get("b")).toBe(true);
    expect(slow.aborted.get("a")).toBeUndefined();

    // A cancelada termina depois: o efeito dela fica registrado, e o resultado não sai.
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

  it("toolCallCancellation de uma chamada que já respondeu não grava nada", async () => {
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

describe("guarda contra o silêncio com o motor OpenAI (servidor falso)", { timeout: 120_000 }, () => {
  let fake: Awaited<ReturnType<typeof startFakeProvider>>;
  afterEach(() => fake.stop());

  /** O motor OpenAI de verdade, falando com o servidor falso. A chave não importa: o servidor é nosso. */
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
    // A saudação: o servidor responde e termina, e a fila de falas do motor fica livre.
    await fake.waitFor((message) => message.type === "response.create");
    fake.send({ type: "response.created", response: {} });
    fake.send({ type: "response.done", response: {} });
    return { callId, transport, session, harness };
  }

  it("interrupção com o agente tocando: o sinal de fala que vem junto arma a guarda", async () => {
    const { transport, session, harness } = await openaiCall("silence-guard-openai-interrupt");

    // 2 s de fala do agente (μ-law 8 kHz, um byte por amostra) chegam à ponte de uma vez.
    fake.send({ type: "response.output_audio.delta", delta: Buffer.alloc(16_000, 0xff).toString("base64") });
    await waitFor(() => transport.sentBytes === 32_000, "the agent audio");
    // Quem ligou fala por cima. O motor avisa a interrupção antes do sinal de fala; na ordem
    // inversa, a janela ainda aberta engoliria o sinal.
    fake.send({ type: "input_audio_buffer.speech_started" });
    await waitFor(() => transport.cleared === 1, "the interruption");
    expect(harness.timers.held()).toContain(WHILE_SPEAKING_MS);

    transport.callerHangup();
    await session.done;
  });

  /** Quem ligou fala e o servidor fecha o item; a transcrição arma a guarda. */
  const callerSpeaks = async (harness: SessionHarness, item: string): Promise<void> => {
    fake.send({ type: "input_audio_buffer.speech_started" });
    fake.send({ type: "input_audio_buffer.speech_stopped" });
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: item });
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: item, delta: "Quero marcar uma consulta" });
    await waitFor(() => harness.timers.held().includes(AFTER_WORDS_MS), "the guard to arm on the caller words");
  };
  /** O servidor responde: o primeiro áudio chega ao transporte. */
  const serverAnswers = async (transport: ManualTransport): Promise<void> => {
    const sent = transport.sentBytes;
    fake.send({ type: "response.created", response: {} });
    fake.send({ type: "response.output_audio.delta", delta: Buffer.alloc(160, 0xff).toString("base64") });
    await waitFor(() => transport.sentBytes > sent, "the agent audio");
    fake.send({ type: "response.done", response: {} });
  };
  /**
   * Um turno de barulho: o servidor vê o início da fala e nunca o fim (sem `speech_stopped`, sem item
   * fechado). A guarda fecha a vez aos 20 s (`WHILE_SPEAKING_MS`), e o motor age: manda o `commit` e pede a resposta.
   * `stoppedAfter`: o servidor manda o `speech_stopped` depois do `commit` manual.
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

  it("L3a: o servidor fecha o item e responde em 3000 ms: a guarda fecha a vez sem o motor agir, e o turno lento entra na conta", async () => {
    const { callId, transport, session, harness } = await openaiCall("latency-openai-slow");
    await callerSpeaks(harness, "i1");
    harness.clock.advance(800);
    await serverAnswers(transport);
    harness.clock.advance(5000);
    await callerSpeaks(harness, "i2");
    // O servidor está lento: a guarda fecha a vez, e o motor não manda nada (o item já está fechado).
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
    it(`${stoppedAfter ? "A2" : "A1"}: 800 ms e um turno de barulho que a guarda fecha${stoppedAfter ? ", com o speech_stopped depois do commit" : ""}: turns 1 e guardTurns 1`, async () => {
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
      // O turno de barulho não tem marco antes do `commit`: conta na hora em que o motor agiu, e o
      // `speech_stopped` que vier depois é o mesmo turno. Com 1 turno medido, os máximos são os dele.
      expect(events.filter((event) => event.kind === "turn_latency").map((event) => event.payload)).toEqual([
        { engine: "openai-realtime", source: "vad", turns: 1, p50Ms: 800, p90Ms: 800, maxMs: 800, toolTurns: 0, toolP50Ms: null, guardTurns: 1 },
      ]);
    });
  }

  it("B: a ligação só com barulho grava um turn_latency com turns 0, guardTurns 1 e os máximos null", async () => {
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

  it("o servidor fecha o item e nunca começa a resposta: closeCallerTurn não age, e a guarda pede para repetir depois de 8 s", async () => {
    const { callId, transport, session, harness } = await openaiCall("silence-guard-openai-stuck");

    fake.send({ type: "input_audio_buffer.speech_started" });
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: "i1" });
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", delta: "Quero marcar uma consulta" });
    await waitFor(() => harness.timers.held().includes(AFTER_WORDS_MS), "the guard to arm on the caller words");

    // O `response.created` nunca vem. A guarda fecha o turno, e o motor não manda nada, porque o
    // servidor já fechou o item.
    harness.clock.advance(AFTER_WORDS_MS);
    expect(harness.timers.fire(AFTER_WORDS_MS)).toBe(1);
    harness.clock.advance(AFTER_CLOSE_MS);
    expect(harness.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    // O motor segue dizendo que responde (o item fechado sem resposta): a guarda espera um prazo a
    // mais, e só um. Depois dele, pede mesmo assim.
    harness.clock.advance(AFTER_CLOSE_MS);
    expect(harness.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    // O agente não fica calado: a primeira mensagem de commit ou de resposta é o pedido para repetir.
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
  it("send_dtmf pedido pelo motor chega ao transporte da chamada e deixa o rastro", async () => {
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

describe("tetos da chamada", { timeout: 120_000 }, () => {
  it("duração máxima: o agente se despede e a chamada termina, com o motivo", async () => {
    const manual = manualEngine({ keyless: true });
    const { callId, transport, start, harness } = await scene("ceiling-duration", { engine: "manual", maxCallSeconds: 45, transferTo: "+5531988887777" }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    expect(harness.timers.held()).toContain(45_000);
    expect(manual.said).toEqual([]);

    expect(harness.timers.fire(45_000)).toBe(1);
    expect(manual.said).toEqual([expect.stringContaining("tempo máximo")]);
    // Durante a despedida o que quem ligou diz não vai mais ao motor, e ferramenta não roda.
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

  it("teto de custo sem número de transferência: soma os incrementos de uso, grava o evento, despede e encerra", async () => {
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
    // Uso que chega durante a despedida ainda é medido, e o teto não dispara de novo.
    manual.emit("usage", { seconds: 6 });

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toEqual({ status: "completed", endReason: "cost_ceiling", costCents: 160 });
    const events = await eventsOf(app, callId);
    expect(events.map((event) => event.kind)).toEqual(["call_started", "call_answered", "recording_notice", "cost_ceiling_reached", "call_ended", "task_queued", "task_queued"]);
    expect(events[3]?.payload).toEqual({ costCents: 150, ceilingCents: 150 });
    expect(events[4]?.payload).toEqual({ status: "completed", reason: "cost_ceiling", costCents: 160, seconds: 96 });
    // O extrato tem uma linha por medição, cada uma no agente da ligação, e a soma dele é o custo da chamada.
    expect(await ledgerOf(app, callId)).toEqual([
      { engine: "manual", agent_id: agentId, seconds: 6, input_tokens: 0, output_tokens: 0, cost_cents: 10 },
      { engine: "manual", agent_id: agentId, seconds: 30, input_tokens: 0, output_tokens: 500, cost_cents: 50 },
      { engine: "manual", agent_id: agentId, seconds: 60, input_tokens: 1000, output_tokens: 0, cost_cents: 100 },
    ]);
    expect((await callOf(app, callId)).cost_cents).toBe(160);
    expect(transport.hangups).toBe(1);
  });

  it("teto de custo com número de transferência: avisa que vai transferir e transfere", async () => {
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

  it("teto zero é sem teto", async () => {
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

describe("o modelo que o motor pede à parte (sideUsage, item 3.4 da revisão fria da 0.50.0)", { timeout: 120_000 }, () => {
  const sideLines = (callId: string) =>
    withSystem(app, (q) =>
      q.many<{ engine: string; model: string | null; agent_id: string | null; seconds: number; input_tokens: number; output_tokens: number; cost_cents: number; cost_estimated: boolean; cost_measured: boolean }>(
        "select engine, model, agent_id, seconds, input_tokens, output_tokens, cost_cents, cost_estimated, cost_measured from usage_ledger where call_id = $1 order by at, cost_cents",
        [callId],
      ),
    );
  // A transcrição de quem ligou: 60 centavos por minuto, para a conta ficar redonda.
  const transcription = { model: "gpt-4o-mini-transcribe", pricing: { centsPerMinute: 60, checkedOn: "2030-05-10", source: "teste" } };

  it("entra no extrato com o modelo dele, soma ao custo da chamada e conta para o teto", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const { callId, agentId, start, harness } = await scene("side-usage-ceiling", { engine: "manual", costCeilingCents: 150 }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    manual.emit("usage", { seconds: 60 });
    await waitFor(async () => (await callOf(app, callId)).cost_cents === 100, "the engine cost");
    expect(manual.said).toEqual([]);
    // Sem o consumo do provedor: o motor estimou 60 s de áudio, a 60 centavos por minuto. Soma ao motor e passa o teto.
    manual.emit("sideUsage", { ...transcription, usage: { seconds: 60 }, estimated: true });
    await waitFor(async () => (await kindsOf(app, callId)).includes("cost_ceiling_reached"), "the ceiling event");
    expect(manual.said).toEqual([expect.stringContaining("encerrar esta ligação")]);

    expect(harness.timers.fire(6000)).toBe(1);
    expect(await session.done).toEqual({ status: "completed", endReason: "cost_ceiling", costCents: 160 });
    const events = await eventsOf(app, callId);
    expect(events.find((event) => event.kind === "cost_ceiling_reached")?.payload).toEqual({ costCents: 160, ceilingCents: 150 });
    // A duração da chamada é a do motor: o áudio que a transcrição ouviu é o mesmo, e não soma tempo.
    expect(events.find((event) => event.kind === "call_ended")?.payload).toMatchObject({ costCents: 160, seconds: 60 });
    expect(await sideLines(callId)).toEqual([
      { engine: "manual", model: "gpt-4o-mini-transcribe", agent_id: agentId, seconds: 60, input_tokens: 0, output_tokens: 0, cost_cents: 60, cost_estimated: true, cost_measured: true },
      { engine: "manual", model: null, agent_id: agentId, seconds: 60, input_tokens: 0, output_tokens: 0, cost_cents: 100, cost_estimated: false, cost_measured: true },
    ]);
  });

  it("com o consumo em tokens: a linha não é estimada, e os incrementos somam no preço dele", async () => {
    const manual = manualEngine({ keyless: true, centsPerMinute: 100 });
    const { callId, transport, start } = await scene("side-usage-tokens", { engine: "manual", costCeilingCents: 0 }, manual);
    const session = start();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    // 1 milhão de tokens de entrada a 125 centavos, em duas medições: a primeira leva 63 centavos (arredondado para cima), a segunda, a diferença.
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

describe("gravação a pedido de quem ligou", { timeout: 120_000 }, () => {
  const PEDIDO = "Por favor, não quero que essa conversa fique gravada.";
  const USER = "0c000000-0000-4000-8000-000000000003";

  /** Chamada com a gravação ligada ou não, pronta para o pedido chegar. */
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

  /** `callOf` traz colunas fixas; as da parada ficam de fora, então vão por consulta direta. */
  async function paradaDaChamada(callId: string) {
    return withSystem(app, (q) =>
      q.one<{ recording_paused_by: string | null; recording_pause_reason: string | null; recording_paused_at: Date | null }>(
        "select recording_paused_by, recording_pause_reason, recording_paused_at from calls where id = $1",
        [callId],
      ),
    );
  }

  it("o agente para quando a pessoa pede, e a frase do pedido fica no arquivo e não nos argumentos da ferramenta", async () => {
    const { dir, manual, made, session, file } = await chamada("recording-agent-stop", true);

    made.transport.callerAudio(200); // a fala em que a pessoa pediu
    await new Promise((resolve) => setTimeout(resolve, 120)); // deixa o quadro chegar ao gravador
    manual.emit("toolCall", { id: "t1", name: "stop_recording", args: { reason: PEDIDO } });

    await waitFor(async () => manual.toolResults.length > 0, "o resultado da ferramenta");
    expect(manual.toolResults.at(-1)?.result).toMatchObject({ ok: true, data: { recording: "stopped" } });
    expect(await paradaDaChamada(made.callId)).toMatchObject({ recording_paused_by: "agent", recording_pause_reason: PEDIDO, recording_paused_at: expect.any(Date) });
    const events = await eventsOf(app, made.callId);
    expect(events.find((event) => event.kind === "recording_paused")?.payload).toEqual({ by: "agent", reason: PEDIDO });
    expect(events.find((event) => event.kind === "tool_called")?.payload).toEqual({ name: "stop_recording", args: { omitted: "personal_text" } });

    // Um segundo pedido não registra de novo: a gravação já parou.
    manual.emit("toolCall", { id: "t2", name: "stop_recording", args: { reason: PEDIDO } });
    await waitFor(async () => manual.toolResults.length > 1, "o segundo resultado");
    expect(manual.toolResults.at(-1)?.result).toMatchObject({ ok: true, data: { recording: "already_stopped" } });

    made.transport.callerAudio(100); // dito DEPOIS do pedido: não pode entrar no arquivo
    made.transport.callerHangup();
    await session.done;
    expect((await kindsOf(app, made.callId)).filter((kind) => kind === "recording_paused")).toHaveLength(1);

    // 8 kHz, 16 bits, dois canais: 32 bytes por milissegundo de áudio.
    const wav = await readFile(file);
    const audio = wav.length - 44;
    expect(audio).toBeGreaterThan(200 * 32 * 0.8); // o pedido (200 ms) ficou gravado
    expect(audio).toBeLessThan(300 * 32 * 0.9); // os 100 ms ditos depois da parada, não
    await rm(dir, { recursive: true, force: true });
  });

  it("sem gravação, o agente ouve que a chamada not being recorded, e nada é registrado como parada", async () => {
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

  it("o pedido do painel que chega enquanto o arquivo ainda abre espera a abertura e para a gravação", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    const manual = manualEngine({ keyless: true });
    const made = await scene("recording-stop-while-opening", { engine: "manual", greeting: "Bom dia.", tools: ["stop_recording"] }, manual);
    await putSetting(app, made.organizationId, "calls.recording_enabled", true, false);
    const session = startCallSession(
      { ...made.harness.deps, recordingsDir: dir },
      { organizationId: made.organizationId, callId: made.callId, agentId: made.agentId, transport: made.transport },
    );
    // A sessão já existe para o painel, mas o arquivo ainda não abriu: sem esperar, a resposta seria
    // "não está gravando" e a gravação começaria logo depois.
    expect(await session.stopRecording(USER, "não quero ser gravado")).toBe("stopped");
    expect(await paradaDaChamada(made.callId)).toMatchObject({ recording_paused_by: "human", recording_pause_reason: "não quero ser gravado" });
    made.transport.callerHangup();
    await session.done;
    await rm(dir, { recursive: true, force: true });
  });

  it("o pedido do painel para a gravação e registra quem pediu; sem gravação, diz que não havia o que parar", async () => {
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
    // Chamada encerrada: não há mais o que pedir a ela.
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

describe("o eco do vocabulário na transcrição de quem ligou (DESA-588), com o motor OpenAI e o servidor falso", { timeout: 120_000 }, () => {
  let fake: Awaited<ReturnType<typeof startFakeProvider>>;
  afterEach(() => fake.stop());
  const ECHO = "Names and terms that may appear: Helena, Clínica Aurélia, botox, Dra. Camila Duarte.";

  it("o eco vira `transcript_discarded` com `{ reason, words }` e sem o texto; o custo da transcrição fica no extrato; o resumo e a análise não leem o eco", async () => {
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
    // Nenhum evento da ligação guarda o texto ecoado: nem o descarte, nem outro.
    expect(events.filter((event) => JSON.stringify(event.payload).includes("Names and terms"))).toEqual([]);

    // O custo da transcrição do eco é real: a linha do modelo de transcrição está no extrato.
    const lines = await withSystem(app, (q) => q.many<{ model: string | null; input_tokens: number; output_tokens: number }>("select model, input_tokens, output_tokens from usage_ledger where call_id = $1 and model is not null order by at", [callId]));
    expect(lines).toContainEqual({ model: "gpt-4o-mini-transcribe", input_tokens: 120, output_tokens: 20 });

    // O que o resumo e a análise leem (a mesma consulta de `summarize_call` e de `classify_call_outcome`): a fala real, sem o eco.
    const read = await withSystem(app, (q) =>
      q.many<{ kind: string; text: string | null }>("select kind, payload->>'text' as text from call_events where call_id = $1 and kind in ('transcript_user', 'transcript_agent', 'tool_called') order by id", [callId]),
    );
    expect(read.filter((row) => row.kind === "transcript_user")).toEqual([{ kind: "transcript_user", text: "Helena, botox?" }]);
    expect(read.some((row) => row.text?.includes("Clínica Aurélia"))).toBe(false);
  });
});
