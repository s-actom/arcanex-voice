import { createHash, randomUUID } from "node:crypto";
import { encryptSecret, recordEvent, withOrg, withSystem } from "@deskvoice/core";
import { ANALYSIS_SETTING, OUTCOME_SETTING } from "@deskvoice/voice-engine";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCall, createOrganization, depsFor, eventsOf, fakeFetch, fakeLookup, openTestDbs, putSetting, secretKey, t0, task, tasksOf } from "../../test/helpers";
import classifyCallOutcome from "./classify_call_outcome";
import deliverWebhook, { callReportSchema, enqueueCallReports, reportIdempotencyKey } from "./deliver_webhook";
import summarizeCall from "./summarize_call";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

/** The plaintext webhook token. The test verifies that it does not appear in the outgoing body. */
const TOKEN = "tok-secreto-do-crm-123";
const URL_CRM = "https://crm.example.com/calls";
const TELEFONE = "+5511987654321";

/** Writes the list as the dashboard does, with an encrypted token and `events` only when requested. */
const cadastra = (org: string, hooks: { name: string; events?: string[]; timeoutSeconds?: number }[]): Promise<void> =>
  putSetting(
    app,
    org,
    "webhooks.allowed",
    hooks.map((hook) => ({ url: URL_CRM, token: encryptSecret(TOKEN, secretKey), ...hook })),
  );

/** A completed inbound call with an agent, the caller's number, and two utterances. */
const ligacao = async (label: string): Promise<{ org: string; callId: string; agentId: string }> => {
  const org = await createOrganization(app, label);
  const callId = await createCall(app, org, t0);
  const agentId = await withSystem(app, async (q) => {
    const row = await q.one<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, 'Recepção', 'openai-realtime') returning id", [org]);
    await q.exec("update calls set agent_id = $2, status = 'completed', end_reason = 'caller_hangup', ended_at = $3, from_e164 = $4 where id = $1", [
      callId,
      row?.id,
      new Date(t0.getTime() + 95_400),
      TELEFONE,
    ]);
    return row?.id as string;
  });
  await withOrg(app, org, async (q) => {
    await recordEvent(q, callId, "transcript_agent", { text: "Boa tarde, aqui é a Clínica Exemplo." }, t0);
    await recordEvent(q, callId, "transcript_user", { text: "Então pode marcar para terça." }, t0);
  });
  return { org, callId, agentId };
};

const entregas = async (org: string) => (await tasksOf(app, org)).filter((row) => row.kind === "deliver_webhook");
const eventos = async (callId: string, kind: string) => (await eventsOf(app, callId)).filter((event) => event.kind === kind).map((event) => event.payload);
const comTentativa = (org: string, callId: string, name: string, attempts: number) => ({ ...task(org, "deliver_webhook", { name, event: "call.report" }, callId), attempts });
const linhaDa = (callId: string) =>
  withSystem(app, (q) => q.one<{ summary: string | null; outcome: string | null; status: string }>("select summary, outcome, status from calls where id = $1", [callId]));

/** The full analysis response OpenAI would return, in the same format as the analysis test. */
const ANALISE = {
  outcome: "booked",
  confidence: 0.9,
  evidence: "Então pode marcar para terça.",
  criteria: {
    opening: { status: "met", evidence: "Boa tarde, aqui é a Clínica Exemplo." },
    discovery: { status: "partial", evidence: "" },
    objections: { status: "met", evidence: "" },
    accuracy: { status: "met", evidence: "" },
    closing: { status: "missed", evidence: "" },
  },
  temperature: { start: "warm", middle: "warm", end: "hot" },
  objections: [],
  strengths: ["Foi direto ao ponto."],
  weaknesses: [],
  nextStep: "Confirmar a consulta de terça.",
};
const openai = (): typeof fetch =>
  vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ANALISE) } }], usage: { prompt_tokens: 600, completion_tokens: 100 } }), { status: 200 })) as unknown as typeof fetch;

describe("deliver_webhook: report for each call", () => {
  it("after the call, runs summarization and analysis and delivers the expected webhook report without credentials or phone numbers", async () => {
    const { org, callId, agentId } = await ligacao("relatorio ponta a ponta");
    await withSystem(app, async (q) => {
      for (const key of [OUTCOME_SETTING, ANALYSIS_SETTING]) await q.exec("insert into settings (organization_id, key, value) values ($1, $2, 'true'::jsonb)", [org, key]);
      await q.exec("insert into settings (organization_id, key, value) values ($1, 'engine.openai-realtime.api_key', to_jsonb($2::text))", [org, encryptSecret("sk-de-teste", secretKey)]);
    });
    await cadastra(org, [{ name: "crm", events: ["call.report"] }, { name: "outro" }]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    // When analysis is enabled, it queues the report after reading the call.
    expect(await entregas(org)).toEqual([]);
    await classifyCallOutcome.run(task(org, "classify_call_outcome", {}, callId), depsFor(app, { fetch: openai(), lookup: fakeLookup() }));
    const fila = await entregas(org);
    expect(fila.map((row) => row.payload)).toEqual([{ name: "crm", event: "call.report" }]);
    expect(await eventos(callId, "task_queued")).toContainEqual({ taskId: fila[0]?.id, kind: "deliver_webhook" });

    const net = fakeFetch(() => new Response("ok", { status: 202 }));
    await deliverWebhook.run({ ...task(org, "deliver_webhook", fila[0]?.payload, callId), id: fila[0]?.id as string }, depsFor(app, { fetch: net.fetch, lookup: fakeLookup() }));

    expect(net.requests).toHaveLength(1);
    const [pedido] = net.requests;
    expect(pedido?.url).toBe(URL_CRM);
    expect(pedido?.headers).toMatchObject({
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      "idempotency-key": createHash("sha256").update(`${callId}\ncall.report\ncrm`).digest("hex"),
    });
    const corpo = pedido?.body as Record<string, unknown>;
    expect(callReportSchema.safeParse(corpo).success).toBe(true);
    // The strict contract catches a new body field in this test before it leaves the installation.
    expect(Object.keys(corpo).sort()).toEqual(
      ["agentId", "analysis", "callId", "direction", "durationSeconds", "endReason", "endedAt", "event", "outcome", "startedAt", "summary"].sort(),
    );
    expect(corpo).toMatchObject({
      event: "call.report",
      callId,
      agentId,
      direction: "inbound",
      startedAt: t0.toISOString(),
      endedAt: new Date(t0.getTime() + 95_400).toISOString(),
      durationSeconds: 95,
      endReason: "caller_hangup",
      outcome: "booked",
    });
    expect(corpo.summary).toEqual((await linhaDa(callId))?.summary);
    expect(corpo.analysis).toMatchObject({ score: 7, nextStep: "Confirmar a consulta de terça.", temperature: { end: "hot" } });
    // The body excludes the token, engine key, and caller's phone number.
    const texto = JSON.stringify(corpo);
    for (const proibido of [TOKEN, "sk-de-teste", TELEFONE, "11987654321"]) expect(texto).not.toContain(proibido);
    expect(await eventos(callId, "webhook_delivered")).toEqual([{ name: "crm", event: "call.report", status: 202, attempt: 1 }]);
  });

  it("neither summarization nor analysis queues a webhook when `events` is absent, the default", async () => {
    const { org, callId } = await ligacao("relatorio desligado");
    await cadastra(org, [{ name: "crm" }, { name: "vazio", events: [] }]);
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    await classifyCallOutcome.run(task(org, "classify_call_outcome", {}, callId), depsFor(app));
    expect(await entregas(org)).toEqual([]);

    // No list or a malformed saved list produces no delivery. The summary remains saved.
    const semLista = await ligacao("relatorio sem lista");
    await summarizeCall.run(task(semLista.org, "summarize_call", {}, semLista.callId), depsFor(app));
    const quebrada = await ligacao("relatorio lista quebrada");
    await putSetting(app, quebrada.org, "webhooks.allowed", { não: "é uma lista" });
    await summarizeCall.run(task(quebrada.org, "summarize_call", {}, quebrada.callId), depsFor(app));
    expect([...(await entregas(semLista.org)), ...(await entregas(quebrada.org))]).toEqual([]);
    expect((await linhaDa(quebrada.callId))?.summary).toContain("Clínica Exemplo");
  });

  it("with analysis disabled, summarization queues one delivery per call and webhook even when rerun", async () => {
    const { org, callId } = await ligacao("relatorio uma vez");
    await cadastra(org, [{ name: "crm", events: ["call.report"] }, { name: "bi", events: ["call.report"] }, { name: "fora" }]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    // With no analysis queued, summarization queues the report.
    expect((await tasksOf(app, org)).map((row) => row.kind)).toEqual(["deliver_webhook", "deliver_webhook"]);
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    await classifyCallOutcome.run(task(org, "classify_call_outcome", {}, callId), depsFor(app));
    expect((await entregas(org)).map((row) => row.payload)).toEqual([
      { name: "crm", event: "call.report" },
      { name: "bi", event: "call.report" },
    ]);

    // After completed tasks are cleaned up, the outcome event remains the duplicate-prevention
    // marker.
    await deliverWebhook.run(task(org, "deliver_webhook", { name: "crm", event: "call.report" }, callId), depsFor(app, { fetch: fakeFetch().fetch, lookup: fakeLookup() }));
    await withSystem(app, (q) => q.exec("delete from tasks where organization_id = $1 and kind = 'deliver_webhook' and payload->>'name' = 'crm'", [org]));
    await withOrg(app, org, (q) => enqueueCallReports(q, callId, t0));
    expect((await entregas(org)).map((row) => row.payload)).toEqual([{ name: "bi", event: "call.report" }]);
  });

  it("on 500, emits webhook_failed on each retry and leaves the call and unrelated tasks intact", async () => {
    const { org, callId } = await ligacao("relatorio 500");
    await cadastra(org, [{ name: "crm", events: ["call.report"] }]);
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    const antes = await linhaDa(callId);
    const outras = (await tasksOf(app, org)).filter((row) => row.kind !== "deliver_webhook");
    const net = fakeFetch(() => new Response("erro", { status: 500 }));
    const deps = depsFor(app, { fetch: net.fetch, lookup: fakeLookup() });

    for (const attempt of [1, 2, 3]) await expect(deliverWebhook.run(comTentativa(org, callId, "crm", attempt), deps)).rejects.toThrow("Webhook crm did not take the call.report: http HTTP 500");

    expect(net.requests).toHaveLength(3);
    // All three attempts share one key, so a receiver honoring the header writes once.
    expect(new Set(net.requests.map((request) => request.headers["idempotency-key"]))).toEqual(new Set([reportIdempotencyKey(callId, "crm")]));
    expect(await eventos(callId, "webhook_failed")).toEqual([
      { name: "crm", event: "call.report", reason: "http", status: 500, attempt: 1, retrying: true },
      { name: "crm", event: "call.report", reason: "http", status: 500, attempt: 2, retrying: true },
      { name: "crm", event: "call.report", reason: "http", status: 500, attempt: 3, retrying: false },
    ]);
    expect(await eventos(callId, "webhook_delivered")).toEqual([]);
    expect(await linhaDa(callId)).toEqual(antes);
    expect((await tasksOf(app, org)).filter((row) => row.kind !== "deliver_webhook")).toEqual(outras);
  });

  it("on a webhook timeout, records webhook_failed and retries", async () => {
    const { org, callId } = await ligacao("relatorio sem resposta");
    await cadastra(org, [{ name: "crm", events: ["call.report"], timeoutSeconds: 1 }]);
    const parado: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error), { once: true }));
    await expect(deliverWebhook.run(comTentativa(org, callId, "crm", 1), depsFor(app, { fetch: parado, lookup: fakeLookup() }))).rejects.toThrow("timeout");
    expect(await eventos(callId, "webhook_failed")).toEqual([{ name: "crm", event: "call.report", reason: "timeout", status: null, attempt: 1, retrying: true }]);
  });

  it("records unreachable for a nonpublic address and sends nothing", async () => {
    const { org, callId } = await ligacao("relatorio endereco interno");
    await cadastra(org, [{ name: "crm", events: ["call.report"] }]);
    const net = fakeFetch();
    await expect(deliverWebhook.run(comTentativa(org, callId, "crm", 3), depsFor(app, { fetch: net.fetch, lookup: fakeLookup({ "crm.example.com": ["10.0.0.5"] }) }))).rejects.toThrow("unreachable");
    expect(net.requests).toEqual([]);
    expect(await eventos(callId, "webhook_failed")).toEqual([{ name: "crm", event: "call.report", reason: "unreachable", status: null, attempt: 3, retrying: false }]);
  });

  it("skips delivery without retrying when the queued webhook stops requesting reports or is removed", async () => {
    const { org, callId } = await ligacao("relatorio desistiu");
    await cadastra(org, [{ name: "crm" }]);
    const net = fakeFetch();
    const deps = depsFor(app, { fetch: net.fetch, lookup: fakeLookup() });
    await deliverWebhook.run(comTentativa(org, callId, "crm", 1), deps);
    await deliverWebhook.run(comTentativa(org, callId, "sumiu", 1), deps);
    expect(net.requests).toEqual([]);
    expect(await eventos(callId, "webhook_failed")).toEqual([
      { name: "crm", event: "call.report", reason: "not_registered", status: null, attempt: 1, retrying: false },
      { name: "sumiu", event: "call.report", reason: "not_registered", status: null, attempt: 1, retrying: false },
    ]);
  });

  it("a data subject erasure request prevents new webhook tasks for the call and suppresses queued delivery", async () => {
    const { org, callId } = await ligacao("relatorio apagada");
    await cadastra(org, [{ name: "crm", events: ["call.report"] }]);
    await withSystem(app, (q) => q.exec("update calls set erased_at = $2 where id = $1", [callId, t0]));
    await withOrg(app, org, (q) => enqueueCallReports(q, callId, t0));
    expect(await entregas(org)).toEqual([]);

    const net = fakeFetch();
    await deliverWebhook.run(comTentativa(org, callId, "crm", 1), depsFor(app, { fetch: net.fetch, lookup: fakeLookup() }));
    expect(net.requests).toEqual([]);
    expect(await eventos(callId, "webhook_failed")).toEqual([{ name: "crm", event: "call.report", reason: "erased", status: null, attempt: 1, retrying: false }]);
  });

  it("refuses a database row that violates the payload contract without sending anything to the destination", async () => {
    const { org, callId } = await ligacao("relatorio fora do schema");
    await cadastra(org, [{ name: "crm", events: ["call.report"] }]);
    // PostgreSQL accepts a version 0 UUID. Our contract (`z.uuid()`, RFC 9562 version and variant)
    // does not.
    const foraDoContrato = `${randomUUID().slice(0, 14)}0${randomUUID().slice(15)}`;
    expect(callReportSchema.shape.agentId.safeParse(foraDoContrato).success).toBe(false);
    await withSystem(app, async (q) => {
      await q.exec("insert into agents (id, organization_id, name, engine) values ($1, $2, 'Fora', 'openai-realtime')", [foraDoContrato, org]);
      await q.exec("update calls set agent_id = $2 where id = $1", [callId, foraDoContrato]);
    });
    const net = fakeFetch();
    await expect(deliverWebhook.run(comTentativa(org, callId, "crm", 1), depsFor(app, { fetch: net.fetch, lookup: fakeLookup() }))).rejects.toThrow();
    expect(net.requests).toEqual([]);
    expect(await eventos(callId, "webhook_delivered")).toEqual([]);
  });

  it("a task from organization A referencing a call from B sends nothing and exposes no data from B in the failure", async () => {
    const a = await ligacao("relatorio org A");
    const b = await ligacao("relatorio org B");
    await cadastra(a.org, [{ name: "crm", events: ["call.report"] }]);
    const RESUMO_DA_B = "Resumo sigiloso da organização B.";
    await withSystem(app, (q) => q.exec("update calls set summary = $2, outcome = 'booked' where id = $1", [b.callId, RESUMO_DA_B]));

    const net = fakeFetch();
    // A fabricated task names organization A and a call that belongs to B.
    const erro = await deliverWebhook.run(comTentativa(a.org, b.callId, "crm", 1), depsFor(app, { fetch: net.fetch, lookup: fakeLookup() })).then(
      () => null,
      (cause: unknown) => cause as Error,
    );
    expect(erro).toBeInstanceOf(Error);
    expect(net.requests).toEqual([]);
    for (const proibido of [RESUMO_DA_B, b.agentId, "booked", "caller_hangup"]) expect(erro?.message).not.toContain(proibido);
    // The attempted delivery leaves no record in B's timeline or anywhere in A.
    expect((await eventsOf(app, b.callId)).filter((event) => event.kind.startsWith("webhook_"))).toEqual([]);
    expect((await eventsOf(app, a.callId)).filter((event) => event.kind.startsWith("webhook_"))).toEqual([]);
  });

  it("rejects a task with no call, an unknown event, or the old format", async () => {
    const { org, callId } = await ligacao("relatorio payload");
    await cadastra(org, [{ name: "crm", events: ["call.report"] }]);
    const deps = depsFor(app, { fetch: fakeFetch().fetch, lookup: fakeLookup() });
    await expect(deliverWebhook.run(task(org, "deliver_webhook", { name: "crm", event: "call.report" }), deps)).rejects.toThrow("needs a task with callId");
    await expect(deliverWebhook.run(task(org, "deliver_webhook", { name: "crm", event: "call.started" }, callId), deps)).rejects.toThrow();
    await expect(deliverWebhook.run(task(org, "deliver_webhook", { name: "crm", payload: { outcome: "completed" } }, callId), deps)).rejects.toThrow();
  });
});
