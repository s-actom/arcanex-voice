import type { AgendaAppointment, AgendaClient, AgendaFreeSlots, AgendaSlot, BookRequest, FreeSlotsRequest, RescheduleRequest } from "../src/connectors/agenda";
import type { ToolContext } from "../src/types";

/** Use a fixed call timestamp rather than the host clock. */
export const AGORA = new Date("2026-11-17T12:00:00-03:00");

/** Two free slots on the following Wednesday in the calendar’s time zone. */
export const HORARIOS_LIVRES: AgendaSlot[] = [
  { startsAt: "2026-11-18T09:00:00-03:00", endsAt: "2026-11-18T10:00:00-03:00" },
  { startsAt: "2026-11-18T14:00:00-03:00", endsAt: "2026-11-18T15:00:00-03:00" },
];

/**
 * The CRM stub stores tool requests like the CRM server. Use it to verify whether a write happened without
 * HTTP, network traffic, or a real CRM.
 */
export interface CrmSimulado extends AgendaClient {
  readonly pedidos: { horarios: FreeSlotsRequest[]; marcacoes: BookRequest[]; remarcacoes: RescheduleRequest[] };
  readonly compromissos: Map<string, AgendaAppointment>;
  /** Set the CRM stub offline so every subsequent request fails as unavailable. */
  foraDoAr(motivo?: string | Error): void;
}

export function crmSimulado(options: { slots?: AgendaSlot[]; timezone?: string; hasMore?: boolean; provisional?: boolean; awaitingConfirmation?: boolean } = {}): CrmSimulado {
  const slots = options.slots ?? HORARIOS_LIVRES;
  const timezone = options.timezone ?? "America/Sao_Paulo";
  const pedidos = { horarios: [] as FreeSlotsRequest[], marcacoes: [] as BookRequest[], remarcacoes: [] as RescheduleRequest[] };
  const compromissos = new Map<string, AgendaAppointment>();
  const awaitingConfirmation = options.awaitingConfirmation ?? false;
  let falha: Error | null = null;
  let proximo = 0;

  const conferir = (): void => {
    if (falha) throw falha;
  };

  return {
    pedidos,
    compromissos,
    foraDoAr(motivo: string | Error = "connect ECONNREFUSED 10.0.0.5:443") {
      falha = motivo instanceof Error ? motivo : new Error(motivo);
    },
    async freeSlots(pedido: FreeSlotsRequest): Promise<AgendaFreeSlots> {
      pedidos.horarios.push(pedido);
      conferir();
      return { timezone, slots, hasMore: options.hasMore ?? false, provisional: options.provisional ?? false };
    },
    async book(pedido: BookRequest): Promise<AgendaAppointment> {
      pedidos.marcacoes.push(pedido);
      conferir();
      proximo += 1;
      const compromisso = { id: `agendamento-${proximo}`, startsAt: pedido.startsAt, awaitingConfirmation };
      compromissos.set(compromisso.id, compromisso);
      return compromisso;
    },
    async reschedule(pedido: RescheduleRequest): Promise<AgendaAppointment> {
      pedidos.remarcacoes.push(pedido);
      conferir();
      const atual = compromissos.get(pedido.appointmentId);
      if (!atual) throw new Error(`compromisso ${pedido.appointmentId} não existe no CRM (HTTP 404)`);
      const remarcado = { id: atual.id, startsAt: pedido.startsAt, awaitingConfirmation };
      compromissos.set(remarcado.id, remarcado);
      return remarcado;
    },
  };
}

/** Caller identity in the test’s call record. */
export const QUEM_LIGOU = "+5531999998888";

/**
 * Use a fixed clock, capture `say`, and have the database return only the call record for booking caller
 * identity. Fail the test on other queries.
 */
export function contextoDaAgenda(
  language = "pt-BR",
  ligacao: { direction: "inbound" | "outbound"; from_e164: string | null; to_e164: string | null } | null = { direction: "inbound", from_e164: QUEM_LIGOU, to_e164: "+5531300000000" },
): ToolContext & { said: string[] } {
  const said: string[] = [];
  const naoUsaBanco = async (): Promise<never> => {
    throw new Error("as ferramentas de agenda só leem o registro da ligação");
  };
  const umaLinha = async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
    if (sql === "select direction, from_e164, to_e164 from calls where id = $1" && params?.[0] === "call-1") return ligacao as T | null;
    return naoUsaBanco();
  };
  return {
    organizationId: "org-1",
    callId: "call-1",
    agentId: "agent-1",
    language,
    q: { organizationId: "org-1", many: naoUsaBanco, one: umaLinha, exec: naoUsaBanco },
    clock: { now: () => AGORA },
    telephony: {
      canTransfer: true,
      transfer: async () => undefined,
      hangup: async () => undefined,
      pauseRecording: async () => "not_recording",
    },
    say: (texto) => {
      said.push(texto);
    },
    waitForApproval: async () => "denied",
    said,
  };
}
