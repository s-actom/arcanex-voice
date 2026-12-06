import { describe, expect, it } from "vitest";
import { contextoDaAgenda, crmSimulado, QUEM_LIGOU } from "../../test/agenda";
import { createAgendaRemarcar } from "./agenda_remarcar";

const NOVO_HORARIO = "2026-11-18T14:00:00-03:00";

describe("agenda_remarcar", () => {
  it("changes the time of an existing appointment after confirmation", async () => {
    const crm = crmSimulado();
    const marcado = await crm.book({ serviceType: "Consulta", startsAt: "2026-11-18T09:00:00-03:00", callerE164: QUEM_LIGOU, callId: "call-1" });

    const result = await createAgendaRemarcar({ agenda: crm }).run({ appointment_id: marcado.id, starts_at: NOVO_HORARIO, confirmed: true }, contextoDaAgenda());

    expect(result).toMatchObject({ ok: true, data: { appointmentId: marcado.id, startsAt: NOVO_HORARIO } });
    expect(crm.pedidos.remarcacoes).toEqual([{ appointmentId: marcado.id, startsAt: NOVO_HORARIO, callId: "call-1" }]);
    expect(crm.compromissos.get(marcado.id)?.startsAt).toBe(NOVO_HORARIO);
  });

  it("without spoken confirmation, changes nothing", async () => {
    const crm = crmSimulado();
    const marcado = await crm.book({ serviceType: "Consulta", startsAt: "2026-11-18T09:00:00-03:00", callerE164: QUEM_LIGOU, callId: "call-1" });

    const result = await createAgendaRemarcar({ agenda: crm }).run({ appointment_id: marcado.id, starts_at: NOVO_HORARIO, confirmed: false }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("the caller has not confirmed");
    // Refusing before contacting the calendar restores the per-call slot.
    expect(result.noEffect).toBe(true);
    expect(crm.pedidos.remarcacoes).toEqual([]);
    expect(crm.compromissos.get(marcado.id)?.startsAt).toBe("2026-11-18T09:00:00-03:00");
  });

  it("an appointment unknown to the CRM gets a spoken refusal without throwing", async () => {
    const crm = crmSimulado();

    const result = await createAgendaRemarcar({ agenda: crm }).run({ appointment_id: "nao-existe", starts_at: NOVO_HORARIO, confirmed: true }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("did not respond");
    expect(result.message).toContain("create_task");
  });

  it("a Spanish agent gives the wait message in Spanish", async () => {
    const crm = crmSimulado();
    const marcado = await crm.book({ serviceType: "Consulta", startsAt: "2026-11-18T09:00:00-03:00", callerE164: QUEM_LIGOU, callId: "call-0" });
    const ctx = contextoDaAgenda("es");

    const result = await createAgendaRemarcar({ agenda: crm }).run({ appointment_id: marcado.id, starts_at: NOVO_HORARIO, confirmed: true }, ctx);

    expect(result.ok).toBe(true);
    expect(ctx.said).toEqual(["Un momento, estoy cambiando la cita."]);
  });
});
