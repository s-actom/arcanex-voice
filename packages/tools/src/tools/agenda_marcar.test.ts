import { describe, expect, it } from "vitest";
import { contextoDaAgenda, crmSimulado, QUEM_LIGOU } from "../../test/agenda";
import { AgendaError } from "../connectors/agenda";
import { createAgendaMarcar } from "./agenda_marcar";

const ESCOLHIDO = "2026-11-18T14:00:00-03:00";

describe("agenda_marcar", () => {
  it("books the chosen time once after caller confirmation", async () => {
    const crm = crmSimulado();
    const ctx = contextoDaAgenda();

    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, ctx);

    expect(result).toMatchObject({ ok: true, data: { appointmentId: "agendamento-1", startsAt: ESCOLHIDO } });
    expect(result.message).toContain("Appointment booked");
    expect(crm.pedidos.marcacoes).toEqual([{ serviceType: "Consulta", startsAt: ESCOLHIDO, callerE164: QUEM_LIGOU, callId: "call-1" }]);
    expect(ctx.said).toEqual(["Um instante, estou marcando."]);
  });

  it("without spoken confirmation, asks for confirmation and writes nothing", async () => {
    const crm = crmSimulado();
    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: false }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("the caller has not confirmed");
    // Refusing before contacting the calendar restores the per-call slot.
    expect(result.noEffect).toBe(true);
    expect(result.message).toContain("confirmed=true");
    expect(crm.pedidos.marcacoes).toEqual([]);
    expect(crm.compromissos.size).toBe(0);
  });

  it("rejects a past slot without writing", async () => {
    const crm = crmSimulado();
    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: "2026-11-17T09:00:00-03:00", confirmed: true }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("has passed");
    // Refusing before contacting the calendar restores the per-call slot.
    expect(result.noEffect).toBe(true);
    expect(crm.pedidos.marcacoes).toEqual([]);
  });

  it("without an enabled calendar, gives a spoken refusal even after confirmation", async () => {
    const result = await createAgendaMarcar().run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("is not configured");
    // Refusing before contacting the calendar restores the per-call slot.
    expect(result.noEffect).toBe(true);
    expect(result.message).toContain("create_task");
  });

  it("CRM downtime gives a spoken refusal without throwing or claiming a booking", async () => {
    const crm = crmSimulado();
    crm.foraDoAr();

    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("did not respond");
    expect(result.message).toContain("Do not say the appointment is booked");
    // The CRM may have booked the slot before failing. Keep the slot charged if the outcome is uncertain.
    expect(result.noEffect).toBeUndefined();
    expect(crm.compromissos.size).toBe(0);
  });

  it("an English agent receives an English wait message", async () => {
    const ctx = contextoDaAgenda("en");

    const result = await createAgendaMarcar({ agenda: crmSimulado() }).run({ service_type: "Estimate", starts_at: ESCOLHIDO, confirmed: true }, ctx);

    expect(result.ok).toBe(true);
    expect(ctx.said).toEqual(["One moment, I'm booking that for you."]);
  });

  it("reads the number from the call record and uses the called party on outbound calls", async () => {
    const crm = crmSimulado();
    const ctx = contextoDaAgenda("pt-BR", { direction: "outbound", from_e164: "+5531300000000", to_e164: "+14155550123" });

    await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, ctx);

    expect(crm.pedidos.marcacoes[0]?.callerE164).toBe("+14155550123");
  });

  it.each([
    ["número oculto", null],
    ["o @lid da ligação pelo WhatsApp", "123456789@lid"],
  ])("%s: makes no booking, skips the calendar, and tells the agent to make a note", async (_label, numero) => {
    const crm = crmSimulado();
    const ctx = contextoDaAgenda("pt-BR", { direction: "inbound", from_e164: numero, to_e164: "+5531300000000" });

    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, ctx);

    expect(result).toMatchObject({ ok: false, noEffect: true });
    expect(result.message).toContain("create_task");
    expect(crm.pedidos.marcacoes).toEqual([]);
    expect(ctx.said).toEqual([]);
  });

  it("a team-confirmed booking is not described as \"it is reserved\" until confirmed", async () => {
    const crm = crmSimulado({ awaitingConfirmation: true });

    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, contextoDaAgenda());

    expect(result).toMatchObject({ ok: true, data: { awaitingConfirmation: true } });
    expect(result.message).toContain("the team will confirm");
    expect(result.message).not.toContain("it is reserved");
  });

  it("with an uncertain result, neither claims nor denies success and instructs the agent not to repeat", async () => {
    const crm = crmSimulado();
    crm.foraDoAr(new AgendaError("uncertain", "write did not finish: SafeFetchTimeoutError"));

    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, contextoDaAgenda());

    expect(result).toMatchObject({ ok: false, outcome: "unknown" });
    expect(result.message).toContain("the team will check");
    expect(result.message).toContain("Do not say it was or was not booked");
    expect(result.message).toContain("do not call the tool again");
  });

  it.each([
    ["slot_unavailable", "agenda_horarios_livres"],
    ["ambiguous_contact", "More than one contact"],
    ["not_published", "Do not say it is fully booked"],
  ] as const)("refuses %s using the application’s wording without relaying the CRM text", async (refusal, esperado) => {
    const crm = crmSimulado();
    crm.foraDoAr(new AgendaError("refused", "texto do CRM que não pode chegar ao modelo", refusal));

    const result = await createAgendaMarcar({ agenda: crm }).run({ service_type: "Consulta", starts_at: ESCOLHIDO, confirmed: true }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.outcome).toBeUndefined();
    expect(result.message).toContain(esperado);
    expect(result.message).not.toContain("texto do CRM");
  });
});
