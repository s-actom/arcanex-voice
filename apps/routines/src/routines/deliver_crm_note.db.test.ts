import { CRM_CALL_NOTE_SETTING, encryptSecret, recordEvent, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { createCall, createOrganization, depsFor, eventsOf, fakeFetch, fakeLookup, openTestDbs, putSetting, secretKey, t0, task, tasksOf } from "../../test/helpers";
import deliverCrmNote, { enqueueCrmNote, noteBody } from "./deliver_crm_note";
import summarizeCall from "./summarize_call";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

/**
 * The plaintext connector token. The test checks that it is absent from output where it must never
 * appear.
 */
const TOKEN = "dsk_token-de-teste-do-crm";
const CRM = "https://crm.exemplo.com";
const TELEFONE = "+14155550123";
const CONVERSA = "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f55";

const conectaCrm = (org: string): Promise<void> => putSetting(app, org, "whatsapp.connector", { type: "deskcomm", url: CRM, token: encryptSecret(TOKEN, secretKey), crmUrl: CRM });
const ligaNota = (org: string): Promise<void> => putSetting(app, org, CRM_CALL_NOTE_SETTING, true);

/** A completed inbound call with an English-speaking agent, the caller's number, and two utterances. */
const ligacao = async (label: string): Promise<{ org: string; callId: string }> => {
  const org = await createOrganization(app, label);
  const callId = await createCall(app, org, t0);
  await withSystem(app, async (q) => {
    const row = await q.one<{ id: string }>("insert into agents (organization_id, name, engine, language) values ($1, 'Ava', 'openai-realtime', 'en') returning id", [org]);
    await q.exec("update calls set agent_id = $2, status = 'completed', end_reason = 'caller_hangup', ended_at = $3, from_e164 = $4 where id = $1", [
      callId,
      row?.id,
      new Date(t0.getTime() + 95_400),
      TELEFONE,
    ]);
  });
  await withOrg(app, org, async (q) => {
    await recordEvent(q, callId, "transcript_agent", { text: "Golden Painting, this is Ava." }, t0);
    await recordEvent(q, callId, "transcript_user", { text: "I need a quote to paint my living room." }, t0);
  });
  return { org, callId };
};

const notas = async (org: string) => (await tasksOf(app, org)).filter((row) => row.kind === "deliver_crm_note");
const eventos = async (callId: string, kind: string) => (await eventsOf(app, callId)).filter((event) => event.kind === kind).map((event) => event.payload);
const comTentativa = (org: string, callId: string, attempts: number) => ({ ...task(org, "deliver_crm_note", {}, callId), attempts });
const crmQueResponde = (nota = 201) =>
  fakeFetch((request) =>
    request.url.endsWith("/open-with-contact")
      ? new Response(JSON.stringify({ data: { conversation_id: CONVERSA, contact_id: "c3a4b5d6-1e2f-4a3b-8c4d-5e6f7a8b9c33" } }), { status: 200 })
      : new Response("{}", { status: nota }),
  );

describe("deliver_crm_note: call summary as a CRM note (#330, slice 3)", () => {
  it("stores the summary, queues the note, and adds it to the caller's CRM conversation without putting the token in the body", async () => {
    const { org, callId } = await ligacao("nota ponta a ponta");
    await conectaCrm(org);
    await ligaNota(org);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    const fila = await notas(org);
    expect(fila).toHaveLength(1);
    expect(await eventos(callId, "task_queued")).toContainEqual({ taskId: fila[0]?.id, kind: "deliver_crm_note" });

    const net = crmQueResponde();
    await deliverCrmNote.run({ ...comTentativa(org, callId, 1), id: fila[0]?.id as string }, depsFor(app, { fetch: net.fetch, lookup: fakeLookup() }));

    const [abrir, nota] = net.requests;
    expect(abrir?.url).toBe(`${CRM}/api/v1/conversations/open-with-contact`);
    expect(abrir?.body).toEqual({ phone_number: TELEFONE });
    expect(nota?.url).toBe(`${CRM}/api/v1/conversations/${CONVERSA}/notes`);
    const corpo = (nota?.body as { body: string }).body;
    const resumo = (await withSystem(app, (q) => q.one<{ summary: string }>("select summary from calls where id = $1", [callId])))?.summary;
    expect(corpo).toBe(`Arcanex Voice call · inbound · ${t0.toISOString().slice(0, 16).replace("T", " ")} UTC · 2 min\n\n${resumo}`);
    expect(JSON.stringify(net.requests.map((request) => request.body))).not.toContain(TOKEN);
    expect(await eventos(callId, "crm_note_sent")).toEqual([{ status: 201, attempt: 1 }]);
  });

  it("with a CRM connector and the default disabled setting, queues nothing", async () => {
    const { org, callId } = await ligacao("nota desligada");
    await conectaCrm(org);
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    expect(await notas(org)).toEqual([]);
  });

  it("queues one note per call even if the summary reruns after the task leaves the table", async () => {
    const { org, callId } = await ligacao("nota uma vez");
    await conectaCrm(org);
    await ligaNota(org);
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    expect(await notas(org)).toHaveLength(1);

    await deliverCrmNote.run(comTentativa(org, callId, 1), depsFor(app, { fetch: crmQueResponde().fetch, lookup: fakeLookup() }));
    await withSystem(app, (q) => q.exec("delete from tasks where organization_id = $1 and kind = 'deliver_crm_note'", [org]));
    await withOrg(app, org, (q) => enqueueCrmNote(q, callId, t0));
    expect(await notas(org)).toEqual([]);
  });

  it("for CRM failures (5xx), records the retry in the timeline and gives up on the last attempt without throwing", async () => {
    const { org, callId } = await ligacao("nota com falha");
    await conectaCrm(org);
    await ligaNota(org);
    await withSystem(app, (q) => q.exec("update calls set summary = 'Quer orçamento.' where id = $1", [callId]));
    const falha = fakeFetch(() => new Response("{}", { status: 503 }));

    await expect(deliverCrmNote.run(comTentativa(org, callId, 1), depsFor(app, { fetch: falha.fetch, lookup: fakeLookup() }))).rejects.toThrow("HTTP 503");
    await deliverCrmNote.run(comTentativa(org, callId, 3), depsFor(app, { fetch: falha.fetch, lookup: fakeLookup() }));

    expect(await eventos(callId, "crm_note_failed")).toEqual([
      { reason: "http", status: 503, attempt: 1, retrying: true },
      { reason: "http", status: 503, attempt: 3, retrying: false },
    ]);
  });

  it("explains the missing CRM conversation (no channel) and does not retry", async () => {
    const { org, callId } = await ligacao("nota sem conversa");
    await conectaCrm(org);
    await ligaNota(org);
    await withSystem(app, (q) => q.exec("update calls set summary = 'Quer orçamento.' where id = $1", [callId]));
    const semCanal = fakeFetch(() => new Response("{}", { status: 404 }));

    await deliverCrmNote.run(comTentativa(org, callId, 1), depsFor(app, { fetch: semCanal.fetch, lookup: fakeLookup() }));
    expect(semCanal.requests).toHaveLength(1);
    expect(await eventos(callId, "crm_note_failed")).toEqual([{ reason: "no_conversation", status: 404, attempt: 1, retrying: false }]);
  });

  it.each<[string, (org: string, callId: string) => Promise<unknown>, string]>([
    ["a opção foi desligada depois de entrar na fila", (org) => withSystem(app, (q) => q.exec("update settings set value = 'false'::jsonb where organization_id = $1 and key = $2", [org, CRM_CALL_NOTE_SETTING])).then(() => undefined), "off"],
    ["a ligação foi apagada a pedido de quem ligou", (_org, callId) => withSystem(app, (q) => q.exec("update calls set erased_at = $2 where id = $1", [callId, t0])), "erased"],
    ["a ligação ficou sem o número de quem ligou", (_org, callId) => withSystem(app, (q) => q.exec("update calls set from_e164 = null where id = $1", [callId])), "no_number"],
  ])("%s: nada sai", async (_caso, muda, motivo) => {
    const { org, callId } = await ligacao(`nota ${motivo}`);
    await conectaCrm(org);
    await ligaNota(org);
    await withSystem(app, (q) => q.exec("update calls set summary = 'Quer orçamento.' where id = $1", [callId]));
    await muda(org, callId);
    const net = crmQueResponde();

    await deliverCrmNote.run(comTentativa(org, callId, 1), depsFor(app, { fetch: net.fetch, lookup: fakeLookup() }));
    expect(net.requests).toEqual([]);
    expect(await eventos(callId, "crm_note_failed")).toEqual([{ reason: motivo, status: null, attempt: 1, retrying: false }]);
  });

  it("treats a connector that no longer points to the CRM as disabled and sends nothing or creates a failure card", async () => {
    const { org, callId } = await ligacao("nota sem crm");
    await putSetting(app, org, "whatsapp.connector", { type: "deskcomm", url: CRM, token: encryptSecret(TOKEN, secretKey) });
    await ligaNota(org);
    await withSystem(app, (q) => q.exec("update calls set summary = 'Quer orçamento.' where id = $1", [callId]));
    const net = crmQueResponde();

    await deliverCrmNote.run(comTentativa(org, callId, 1), depsFor(app, { fetch: net.fetch, lookup: fakeLookup() }));
    expect(net.requests).toEqual([]);
    expect(await eventos(callId, "crm_note_failed")).toEqual([]);
    expect(await eventos(callId, "crm_note_skipped")).toEqual([{ reason: "no_crm" }]);
  });

  it.each<[number, string, string]>([
    [429, "rate_limited", "o teto de escrita do token"],
    [409, "channel_unavailable", "o canal desligado ou fora do ar"],
  ])("when the CRM refuses to open the conversation with %i (%s, %s), retries with the specific reason", async (status, motivo) => {
    const { org, callId } = await ligacao(`nota ${motivo}`);
    await conectaCrm(org);
    await ligaNota(org);
    await withSystem(app, (q) => q.exec("update calls set summary = 'Quer orçamento.' where id = $1", [callId]));
    const recusa = fakeFetch(() => new Response("{}", { status }));

    await expect(deliverCrmNote.run(comTentativa(org, callId, 1), depsFor(app, { fetch: recusa.fetch, lookup: fakeLookup() }))).rejects.toThrow(`HTTP ${status}`);
    expect(await eventos(callId, "crm_note_failed")).toEqual([{ reason: motivo, status, attempt: 1, retrying: true }]);
  });
});

describe("noteBody", () => {
  const base = { direction: "outbound" as const, started_at: t0, ended_at: new Date(t0.getTime() + 20_000), summary: "Retorno do pedido de orçamento." };
  it("uses the agent's language for the header and shows a duration of at least 1 minute", () => {
    const quando = `${t0.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    expect(noteBody({ ...base, language: "pt-BR" })).toBe(`Ligação pelo Arcanex Voice · feita · ${quando} · 1 min\n\nRetorno do pedido de orçamento.`);
    expect(noteBody({ ...base, language: "es" })).toBe(`Llamada por Arcanex Voice · realizada · ${quando} · 1 min\n\nRetorno do pedido de orçamento.`);
    expect(noteBody({ ...base, ended_at: null, language: null })).toBe(`Arcanex Voice call · outbound · ${quando}\n\nRetorno do pedido de orçamento.`);
  });
});
