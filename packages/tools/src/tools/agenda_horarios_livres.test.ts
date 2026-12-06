import { describe, expect, it } from "vitest";
import { AGORA, HORARIOS_LIVRES, contextoDaAgenda, crmSimulado } from "../../test/agenda";
import { createAgendaHorariosLivres } from "./agenda_horarios_livres";

describe("agenda_horarios_livres", () => {
  it("queries the requested window and returns open slots with their time zone", async () => {
    const crm = crmSimulado();
    const ctx = contextoDaAgenda();

    const result = await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Consulta", from: "2026-11-18T00:00:00-03:00", to: "2026-11-19T00:00:00-03:00" }, ctx);

    expect(result).toMatchObject({ ok: true, data: { slots: HORARIOS_LIVRES, timezone: "America/Sao_Paulo" } });
    expect(crm.pedidos.horarios).toEqual([
      { serviceType: "Consulta", from: "2026-11-18T03:00:00.000Z", to: "2026-11-19T03:00:00.000Z", durationMinutes: undefined, callId: "call-1" },
    ]);
    // The agent receives the spoken wording for the first slot and instructions to confirm it before
    // booking.
    expect(result.message).toContain("18/11");
    expect(result.message).toContain("09:00");
    expect(result.message).toContain("confirmed=true");
    expect(ctx.said).toEqual(["Um instante, estou conferindo a agenda."]);
  });

  it("without a window, queries the next seven days from the call clock", async () => {
    const crm = crmSimulado();
    await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Consulta" }, contextoDaAgenda());

    expect(crm.pedidos.horarios[0]?.from).toBe(AGORA.toISOString());
    expect(crm.pedidos.horarios[0]?.to).toBe(new Date(AGORA.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString());
  });

  it("explains the failure when scheduling is not configured", async () => {
    const ctx = contextoDaAgenda();
    const result = await createAgendaHorariosLivres().run({ service_type: "Consulta" }, ctx);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("is not configured");
    expect(result.message).toContain("create_task");
    expect(ctx.said).toEqual([]);
  });

  it("rejects a reversed time window before consulting the schedule", async () => {
    const crm = crmSimulado();
    const result = await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Consulta", from: "2026-11-19T00:00:00-03:00", to: "2026-11-18T00:00:00-03:00" }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("after the start time");
    expect(crm.pedidos.horarios).toEqual([]);
  });

  it("reports an empty result without offering invented times", async () => {
    const crm = crmSimulado({ slots: [] });
    const result = await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Consulta" }, contextoDaAgenda());

    expect(result).toMatchObject({ ok: true, data: { slots: [] } });
    expect(result.message).toContain("There are no available times");
    expect(result.message).toContain("Do not invent a time");
  });

  it("CRM downtime returns a spoken refusal without throwing", async () => {
    const crm = crmSimulado();
    crm.foraDoAr();

    const result = await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Consulta" }, contextoDaAgenda());

    expect(result.ok).toBe(false);
    expect(result.message).toContain("did not respond");
    expect(result.message).toContain("create_task");
  });

  it("an English agent gets English wait and slot messages with 12-hour time", async () => {
    const crm = crmSimulado({ timezone: "America/New_York", slots: [{ startsAt: "2026-11-18T09:00:00-05:00", endsAt: "2026-11-18T10:00:00-05:00" }] });
    const ctx = contextoDaAgenda("en");

    const result = await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Estimate" }, ctx);

    expect(ctx.said).toEqual(["One moment, I'm checking the schedule."]);
    expect(result.message).toContain("Wednesday, 11/18, 9:00");
    expect(result.message).toContain("AM");
    expect(result.message).not.toContain("quarta");
  });

  it("a Spanish agent receives the wait and slot messages in Spanish", async () => {
    const ctx = contextoDaAgenda("es");

    const result = await createAgendaHorariosLivres({ agenda: crmSimulado() }).run({ service_type: "Consulta" }, ctx);

    expect(ctx.said).toEqual(["Un momento, estoy revisando la agenda."]);
    expect(result.message).toContain("miércoles, 18/11, 09:00");
  });

  it("falls back to English for unsupported conversation languages", async () => {
    const ctx = contextoDaAgenda("fr");

    const result = await createAgendaHorariosLivres({ agenda: crmSimulado() }).run({ service_type: "Consulta" }, ctx);

    expect(ctx.said).toEqual(["One moment, I'm checking the schedule."]);
    expect(result.message).toContain("Wednesday, 11/18, 9:00 AM");
  });

  it("an empty page with more calendar results does not report being fully booked", async () => {
    const crm = crmSimulado({ slots: [], hasMore: true });

    const result = await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Consulta" }, contextoDaAgenda());

    expect(result).toMatchObject({ ok: true, data: { slots: [], hasMore: true } });
    expect(result.message).toContain("Do not say it is fully booked");
    expect(result.message).not.toContain("There are no available times");
  });

  it("offers a provisional slot and asks for confirmation", async () => {
    const crm = crmSimulado({ provisional: true });

    const result = await createAgendaHorariosLivres({ agenda: crm }).run({ service_type: "Consulta" }, contextoDaAgenda());

    expect(result).toMatchObject({ ok: true, data: { provisional: true } });
    expect(result.message).toContain("the team will verify");
  });
});

