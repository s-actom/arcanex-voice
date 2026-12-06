import { createAccount, recordEvent, withOrg, withSystem, type CallEventKind } from "@deskvoice/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANALYSIS_SETTING, AUTO_TRANSCRIPTION_SETTING, OUTCOME_SETTING, TRANSCRIPTION_SETTING } from "@deskvoice/voice-engine";
import { createCall, createOrganization, depsFor, openTestDbs, putSetting, putWhatsAppConnector, t0, task, tasksOf } from "../../test/helpers";
import summarizeCall, { OWNER_NOTICE_BODY, OWNER_NOTICE_SETTING, extractiveSummary } from "./summarize_call";

const { app, owner } = openTestDbs();
let org: string;
beforeAll(async () => {
  org = await createOrganization(app, "summarize");
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

const record = (callId: string, events: [CallEventKind, object][]): Promise<void> =>
  withOrg(app, org, async (q) => {
    for (const [kind, payload] of events) await recordEvent(q, callId, kind, payload, t0);
  });
const summaryOf = async (callId: string): Promise<string | null> => (await withSystem(app, (q) => q.one<{ summary: string | null }>("select summary from calls where id = $1", [callId])))?.summary ?? null;

describe("summarize_call", () => {
  it("stores the outcome, utterances, and used tools in calls.summary", async () => {
    const callId = await createCall(app, org, t0);
    await withSystem(app, (q) => q.exec("update calls set status = 'transferred', end_reason = 'pediu atendente' where id = $1", [callId]));
    await record(callId, [
      ["call_started", {}],
      ["transcript_agent", { text: "Olá! Como posso ajudar?" }],
      ["transcript_user", { text: "Quero falar sobre a minha fatura." }],
      ["tool_called", { name: "notify_human", args: {} }],
      ["tool_called", { name: "transfer_to_human", args: {} }],
      ["tool_called", { name: "notify_human", args: {} }],
      ["tool_result", { name: "transfer_to_human", ok: true }],
    ]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));

    expect(await summaryOf(callId)).toBe(
      [
        "Outcome: transferred to a person (pediu atendente).",
        "Conversation:",
        "Agent: Olá! Como posso ajudar?",
        "Caller: Quero falar sobre a minha fatura.",
        "Tools used: notify_human, transfer_to_human.",
      ].join("\n"),
    );
  });

  it("rerunning produces the same summary", async () => {
    const callId = await createCall(app, org, t0);
    await record(callId, [["transcript_user", { text: "Alô?" }]]);
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    const first = await summaryOf(callId);
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    expect(await summaryOf(callId)).toBe(first);
  });

  it("queues outcome classification only when the owner enabled classification or analysis", async () => {
    const desligada = await createOrganization(app, "summarize outcome off");
    const ligada = await createOrganization(app, "summarize outcome on");
    const analise = await createOrganization(app, "summarize analysis on");
    const desligadaDeVolta = await createOrganization(app, "summarize both false");
    await putSetting(app, ligada, OUTCOME_SETTING, true, false);
    await putSetting(app, analise, ANALYSIS_SETTING, true, false);
    await putSetting(app, desligadaDeVolta, OUTCOME_SETTING, false, false);
    await putSetting(app, desligadaDeVolta, ANALYSIS_SETTING, false, false);
    for (const organization of [desligada, ligada, analise, desligadaDeVolta]) {
      const callId = await createCall(app, organization, t0);
      await summarizeCall.run(task(organization, "summarize_call", {}, callId), depsFor(app));
    }

    expect((await tasksOf(app, desligada)).map((queued) => queued.kind)).toEqual([]);
    expect((await tasksOf(app, ligada)).map((queued) => queued.kind)).toEqual(["classify_call_outcome"]);
    expect((await tasksOf(app, analise)).map((queued) => queued.kind)).toEqual(["classify_call_outcome"]);
    expect((await tasksOf(app, desligadaDeVolta)).map((queued) => queued.kind)).toEqual([]);
  });

  it("automatic transcription queues only calls without speech and outcome classification waits for it", async () => {
    const ligada = await createOrganization(app, "summarize auto transcription on");
    const soManual = await createOrganization(app, "summarize manual transcription only");
    for (const organization of [ligada, soManual]) {
      await putSetting(app, organization, OUTCOME_SETTING, true, false);
      await putSetting(app, organization, TRANSCRIPTION_SETTING, true, false);
    }
    await putSetting(app, ligada, AUTO_TRANSCRIPTION_SETTING, true, false);
    const kinds = async (organization: string, callId: string): Promise<string[]> =>
      (await tasksOf(app, organization)).filter((queued) => queued.call_id === callId).map((queued) => queued.kind).sort();

    // For real-time transcription, the voice session stores only speech text without `source` .
    const comFala = await createCall(app, ligada, t0);
    await withOrg(app, ligada, (q) => recordEvent(q, comFala, "transcript_user", { text: "Quero remarcar." }, t0));
    await summarizeCall.run(task(ligada, "summarize_call", {}, comFala), depsFor(app));
    expect(await kinds(ligada, comFala)).toEqual(["classify_call_outcome"]);

    // If there is no speech, transcribe first. Transcription queues a second summarization pass,
    // which queues the outcome.
    const semFala = await createCall(app, ligada, t0);
    await summarizeCall.run(task(ligada, "summarize_call", {}, semFala), depsFor(app));
    expect(await kinds(ligada, semFala)).toEqual(["transcribe_call"]);
    await summarizeCall.run(task(ligada, "summarize_call", {}, semFala), depsFor(app));
    expect(await kinds(ligada, semFala)).toEqual(["classify_call_outcome", "transcribe_call"]);

    // On-demand transcription alone schedules no automatic transcription.
    const manual = await createCall(app, soManual, t0);
    await summarizeCall.run(task(soManual, "summarize_call", {}, manual), depsFor(app));
    expect(await kinds(soManual, manual)).toEqual(["classify_call_outcome"]);
  });

  it("a call erased at the data subject's request gets no summary and no outcome task", async () => {
    const apagada = await createOrganization(app, "summarize erased");
    await putSetting(app, apagada, OUTCOME_SETTING, true, false);
    const callId = await createCall(app, apagada, t0);
    await withSystem(app, (q) => q.exec("update calls set summary = '[apagado a pedido do titular]', erased_at = $2 where id = $1", [callId, t0]));

    await summarizeCall.run(task(apagada, "summarize_call", {}, callId), depsFor(app));

    expect(await summaryOf(callId)).toBe("[apagado a pedido do titular]");
    expect(await tasksOf(app, apagada)).toEqual([]);
  });

  it("gives a clear error for a missing call or call belonging to another organization", async () => {
    await expect(summarizeCall.run(task(org, "summarize_call"), depsFor(app))).rejects.toThrow(/needs a task with callId/);
    const other = await createOrganization(app, "summarize other");
    const foreign = await createCall(app, other, t0);
    await expect(summarizeCall.run(task(org, "summarize_call", {}, foreign), depsFor(app))).rejects.toThrow(/not found/);
    expect(await summaryOf(foreign)).toBeNull();
  });
});

/**
 * Covers WhatsApp notification so the summary can be discovered without opening the dashboard
 * first. It starts disabled, uses a fixed body without speech or caller number, and guards against
 * duplicate messages when the queue reruns `summarize_call` .
 */
describe("sends the owner a WhatsApp notification when the call ends", () => {
  const DONO = "+5511999990000";
  const QUEM_LIGOU = "+5521988887777";
  const ligar = (organizationId: string): Promise<void> => putSetting(app, organizationId, OWNER_NOTICE_SETTING, true, false);
  const recordIn = (organizationId: string, callId: string, events: [CallEventKind, object][]): Promise<void> =>
    withOrg(app, organizationId, async (q) => {
      for (const [kind, payload] of events) await recordEvent(q, callId, kind, payload, t0);
    });
  // `createOrganization` starts with no people. This test creates the recipient as an owner so they
  // can receive the summary. The fixture `createUser` would create an operator instead.
  const dono = (organizationId: string, e164: string | null): Promise<number> =>
    withSystem(app, async (q) =>
      q.exec("insert into users (organization_id, account_id, email, name, role, whatsapp_e164) values ($1, $2, $3, 'Dono', 'owner', $4)", [
        organizationId,
        await createAccount(q, { email: `dono-${organizationId}@example.com`, passwordHash: "x" }),
        `dono-${organizationId}@example.com`,
        e164,
      ]),
    );
  const avisosDe = (organizationId: string): Promise<{ channel: string; target: string | null; body: string }[]> =>
    withSystem(app, (q) =>
      q.many<{ channel: string; target: string | null; body: string }>(
        "select channel, target, body from notifications where organization_id = $1 order by created_at",
        [organizationId],
      ),
    );
  const entregasDe = (organizationId: string): Promise<number> =>
    withSystem(app, async (q) => (await q.many("select id from tasks where organization_id = $1 and kind = 'deliver_notification'", [organizationId])).length);

  it("leaves notification and delivery task absent by default even with a connector and owner number", async () => {
    const org = await createOrganization(app, "aviso desligado");
    await putWhatsAppConnector(app, org);
    await dono(org, DONO);
    const callId = await createCall(app, org, t0);
    await recordIn(org, callId, [["transcript_user", { text: "Alô?" }]]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));

    expect(await avisosDe(org)).toHaveLength(0);
    expect(await entregasDe(org)).toBe(0);
    expect(await summaryOf(callId)).toContain("Outcome:");
  });

  it("with the setting enabled, connector, and owner number, creates one delivery and one fixed notification without speech or a phone number", async () => {
    const org = await createOrganization(app, "resumo no whatsapp");
    await putWhatsAppConnector(app, org);
    await ligar(org);
    await dono(org, DONO);
    const callId = await createCall(app, org, t0);
    await withSystem(app, (q) => q.exec("update calls set from_e164 = $2 where id = $1", [callId, QUEM_LIGOU]));
    await recordIn(org, callId, [
      ["transcript_agent", { text: "Bom dia!" }],
      ["transcript_user", { text: "Quero um orçamento de 30 caixas." }],
    ]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));

    const avisos = await avisosDe(org);
    expect(avisos).toHaveLength(1);
    expect(avisos[0]?.channel).toBe("whatsapp");
    expect(avisos[0]?.target).toBe(DONO);
    expect(avisos[0]?.body).toBe(OWNER_NOTICE_BODY);
    expect(avisos[0]?.body).not.toContain("orçamento");
    expect(avisos[0]?.body).not.toContain(QUEM_LIGOU);
    expect(await entregasDe(org)).toBe(1);
  });

  it("rerunning the task does not send the summary twice", async () => {
    const org = await createOrganization(app, "resumo sem repetir");
    await putWhatsAppConnector(app, org);
    await ligar(org);
    await dono(org, DONO);
    const callId = await createCall(app, org, t0);
    await recordIn(org, callId, [["transcript_user", { text: "Alô?" }]]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));
    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));

    expect(await avisosDe(org)).toHaveLength(1);
    expect(await entregasDe(org)).toBe(1);
  });

  it("keeps the summary in the dashboard when no connector is configured", async () => {
    const org = await createOrganization(app, "resumo sem conector");
    await ligar(org);
    await dono(org, DONO);
    const callId = await createCall(app, org, t0);
    await recordIn(org, callId, [["transcript_user", { text: "Alô?" }]]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));

    expect(await avisosDe(org)).toHaveLength(0);
    expect(await summaryOf(callId)).toContain("Outcome:");
  });

  it("keeps the summary in the dashboard when the owner has no phone number", async () => {
    const org = await createOrganization(app, "resumo sem numero");
    await putWhatsAppConnector(app, org);
    await ligar(org);
    await dono(org, null);
    const callId = await createCall(app, org, t0);
    await recordIn(org, callId, [["transcript_user", { text: "Alô?" }]]);

    await summarizeCall.run(task(org, "summarize_call", {}, callId), depsFor(app));

    expect(await avisosDe(org)).toHaveLength(0);
    expect(await summaryOf(callId)).toContain("Outcome:");
  });
});

describe("extractiveSummary", () => {
  const turns = Array.from({ length: 8 }, (_, index) => ({ speaker: index % 2 === 0 ? ("agent" as const) : ("user" as const), text: `fala ${index + 1}` }));

  it("shows only the first three and last three utterances of a long call", () => {
    expect(extractiveSummary({ status: "completed", endReason: null, turns, toolsUsed: [] })).toBe(
      ["Outcome: completed.", "Beginning of the conversation:", "Agent: fala 1", "Caller: fala 2", "Agent: fala 3", "End of the conversation (8 turns total):", "Caller: fala 6", "Agent: fala 7", "Caller: fala 8"].join("\n"),
    );
  });

  it("reports when no transcript is available and truncates long utterances", () => {
    expect(extractiveSummary({ status: "failed", endReason: "engine_failed", turns: [], toolsUsed: [] })).toBe("Outcome: failed (engine_failed).\nNo speech was transcribed.");
    const long = extractiveSummary({ status: "completed", endReason: null, turns: [{ speaker: "user", text: "a".repeat(500) }], toolsUsed: [] });
    expect(long).toContain(`Caller: ${"a".repeat(200)}…`);
    expect(long).not.toContain("a".repeat(201));
  });
});
