import { randomUUID } from "node:crypto";
import { type Clock, toE164 } from "@deskvoice/core";
import { z } from "zod";
import { callTool, McpHttpError, type McpEndpoint, type McpNet } from "../mcp/client";
import { safeFetch } from "../net/safe-fetch";
import {
  AgendaError,
  type AgendaAppointment,
  type AgendaClient,
  type AgendaFreeSlots,
  type AgendaRefusal,
  type BookRequest,
  type FreeSlotsRequest,
  type RescheduleRequest,
} from "./agenda";

/**
 * DeskcommCRM calendar client, using the CRM's MCP interface (decision
 * [`0022`](../../../../docs/decisions/0022-conector-com-o-deskcomm-pelo-mcp.md)). It calls five
 * `/api/mcp` tools (`crm_list_event_types`, `crm_find_free_slots`, `crm_search_contacts`,
 * `crm_book_appointment`, and `crm_reschedule_appointment`) and uses the REST route
 * `POST /api/v1/conversations/open-with-contact` only to create a contact for a new number. Zod
 * validates each response before conversion. The CRM's `mensagem` field, written for its own model,
 * stays here. Response shapes come from the CRM source (`lib/mcp/tools/agendamento.ts` and
 * `lib/mcp/tools/contacts.ts`, `main` at `ee3b3290`). Observations on a live CRM on 24/11/2026
 * covered `crm_list_event_types`, `crm_find_free_slots` (no published availability and unknown
 * appointment type), and `crm_search_contacts`. The available-times list, booking, and rescheduling
 * shapes come from source inspection only.
 */

/** CRM location and access token. The token is `dsk_…` with `mcp:read` and `mcp:write`. */
export interface DeskcommAgendaConfig {
  /** CRM address without a path, for example `https://crm.exemplo.com`. */
  baseUrl: string;
  token: string;
  /** O canal por onde o CRM cria a conversa de um contato novo. Ausente: a regra do CRM escolhe. */
  channelSessionId?: string;
  /**
   * Time budget for each operation (`freeSlots`, `book`, `reschedule`), across all its CRM
   * requests. When omitted, use `DESKCOMM_AGENDA_OPERATION_TIMEOUT_SECONDS`.
   */
  timeoutSeconds?: number;
}

export interface DeskcommAgendaDeps {
  clock: Clock;
  net?: McpNet;
  /** Idempotency key for each booking. Tests use a fixed value. */
  newIdempotencyKey?: () => string;
}

/**
 * Time budget for the whole operation. A booking takes three to six sequential requests:
 * appointment types, up to three search pages, sometimes contact creation, and booking. The caller
 * waits on the line after hearing the waiting message. Each request uses the remaining time from
 * the shared deadline. Confirm the proposed budget against measured `/api/mcp` latency.
 */
export const DESKCOMM_AGENDA_OPERATION_TIMEOUT_SECONDS = 10;

/** Maximum days the CRM considers for a lookup (`MAXIMO_DE_DIAS` in the CRM). */
const MAX_DAYS_AHEAD = 62;
/** Maximum appointment times the CRM returns for a lookup (`HORARIOS_MAX` in the CRM). */
const MAX_SLOTS = 50;
/** Number of contact search pages to read before giving up on choosing a match. */
const MAX_CONTACT_PAGES = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

// Response shapes from the CRM. With `looseObject`, new fields are safe, but missing required
// fields fail validation.
const refusalShape = z.looseObject({ motivo: z.string(), resultado_incerto: z.boolean().optional() });

const eventTypesShape = z.looseObject({
  tipos: z.array(z.looseObject({ slug: z.string().min(1), nome: z.string(), precisa_confirmacao: z.boolean() })),
});

const freeSlotsShape = z.looseObject({
  horarios: z.array(z.looseObject({ inicio: z.iso.datetime({ offset: true }), fim: z.iso.datetime({ offset: true }) })),
  ha_mais: z.boolean(),
  fuso_da_regra: z.string().min(1),
  publicou_horarios: z.boolean(),
  fuso_suposto: z.boolean(),
  agenda_externa_nunca_lida: z.boolean(),
});

const contactsShape = z.looseObject({
  contacts: z.array(z.looseObject({ id: z.uuid(), phone: z.string().nullable() })),
  cursor: z.string().nullable().optional(),
  has_more: z.boolean().optional(),
});

const appointmentShape = z.looseObject({ id: z.uuid(), starts_at: z.iso.datetime({ offset: true }) });

const bookedShape = z.looseObject({
  marcado: z.literal(true),
  compromisso: appointmentShape,
  aguarda_confirmacao: z.boolean(),
});

const rescheduledShape = z.looseObject({
  remarcado: z.literal(true),
  // Rescheduling to the same time returns only `{ id, inalterado: true }`.
  compromisso: z.union([appointmentShape, z.looseObject({ id: z.uuid(), inalterado: z.literal(true) })]),
});

const openedShape = z.looseObject({ data: z.looseObject({ contact_id: z.uuid() }) });

/** Maps CRM rejection codes. Codes absent from this map become `other`. */
const REFUSALS: Readonly<Record<string, AgendaRefusal>> = {
  tipo_desconhecido: "unknown_service",
  agenda_tipo_desativado: "unknown_service",
  agenda_tipo_de_sistema_externo: "unknown_service",
  agenda_sem_responsavel: "not_published",
  agenda_horario_indisponivel: "slot_unavailable",
  agenda_fora_da_jornada: "slot_unavailable",
  horario_indisponivel: "slot_unavailable",
  not_found: "appointment_not_found",
  agenda_autoridade_externa: "appointment_not_found",
};

/**
 * Refusals where the write may have happened: the same key is still in flight, or another system
 * did not confirm the write.
 */
const UNCERTAIN = new Set(["idempotency_in_progress", "agenda_amigo_unconfirmed"]);

/**
 * Ignore accents and case. "Visita de Orçamento" and "visita de orcamento" refer to the same
 * appointment type.
 */
const fold = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase();

export function createDeskcommAgendaClient(config: DeskcommAgendaConfig, deps: DeskcommAgendaDeps): AgendaClient {
  const base = new URL(config.baseUrl);
  const operationMs = (config.timeoutSeconds ?? DESKCOMM_AGENDA_OPERATION_TIMEOUT_SECONDS) * 1000;
  const endpoint: Omit<McpEndpoint, "timeoutSeconds"> = {
    slug: "deskcomm",
    url: new URL("/api/mcp", base).toString(),
    headerName: "Authorization",
    secret: `Bearer ${config.token}`,
  };
  const net = deps.net ?? {};
  const newKey = deps.newIdempotencyKey ?? randomUUID;
  /**
   * Tracks whether each call's latest lookup was tentative. The resulting booking message says the
   * team will confirm it. Key the bounded cache by call because the client is shared by the
   * organization.
   */
  const provisionalByCall = new Map<string, boolean>();
  /** An operation's deadline, according to `Clock`. */
  const startOperation = (): number => deps.clock.now().getTime() + operationMs;
  /**
   * Milliseconds remaining for the next request. If the time is up, skip the request and return
   * `unavailable` because this request sent nothing.
   */
  const remainingMs = (deadline: number, name: string): number => {
    const remaining = deadline - deps.clock.now().getTime();
    if (remaining <= 0) throw new AgendaError("unavailable", `operation deadline passed before ${name}`);
    return remaining;
  };

  const rememberProvisional = (callId: string, provisional: boolean): void => {
    provisionalByCall.delete(callId);
    provisionalByCall.set(callId, provisional);
    if (provisionalByCall.size > 500) provisionalByCall.delete(provisionalByCall.keys().next().value as string);
  };

  /**
   * Calls a tool and returns the response JSON. MCP `isError` and non-JSON responses are
   * `unavailable` on reads and `uncertain` on writes because the CRM may have saved the write
   * before failing.
   */
  async function call(deadline: number, name: string, args: Record<string, unknown>, writing = false, headers: Record<string, string> = {}): Promise<unknown> {
    const timeoutSeconds = remainingMs(deadline, name) / 1000;
    const result = await callTool({ ...endpoint, timeoutSeconds }, name, args, net, headers);
    const failed = writing ? "uncertain" : "unavailable";
    if (result.isError) throw new AgendaError(failed, `${name} answered isError`);
    try {
      return JSON.parse(result.text) as unknown;
    } catch {
      throw new AgendaError(failed, `${name} answered something that is not JSON`);
    }
  }

  /** An invalid success response may be a recognized refusal or may be malformed. */
  function refusalOf(name: string, payload: unknown, writing: boolean): AgendaError {
    const refusal = refusalShape.safeParse(payload);
    if (!refusal.success) return new AgendaError(writing ? "uncertain" : "unavailable", `${name} answered out of shape`);
    const { motivo, resultado_incerto } = refusal.data;
    if (writing && (resultado_incerto === true || UNCERTAIN.has(motivo))) {
      return new AgendaError("uncertain", `${name} refused with ${motivo}, result uncertain`);
    }
    return new AgendaError("refused", `${name} refused with ${motivo}`, REFUSALS[motivo] ?? "other");
  }

  /** Finds the appointment type by its operator-defined name or slug. */
  async function serviceOf(deadline: number, serviceType: string): Promise<{ slug: string; needsConfirmation: boolean }> {
    const payload = await call(deadline, "crm_list_event_types", {});
    const parsed = eventTypesShape.safeParse(payload);
    if (!parsed.success) throw new AgendaError("unavailable", "crm_list_event_types answered out of shape");
    const wanted = fold(serviceType);
    const found = parsed.data.tipos.find((type) => fold(type.slug) === wanted || fold(type.nome) === wanted);
    if (!found) throw new AgendaError("refused", "service type not found in crm_list_event_types", "unknown_service");
    return { slug: found.slug, needsConfirmation: found.precisa_confirmacao };
  }

  /**
   * Finds the caller's contact. The CRM uses substring search, so compare exact phone numbers after
   * normalization. Use a single match, create a contact with `open-with-contact` if none match, and
   * refuse multiple matches.
   */
  async function contactOf(deadline: number, callerE164: string): Promise<string> {
    const matches = new Set<string>();
    let cursor: string | undefined;
    for (let page = 1; ; page += 1) {
      const payload = await call(deadline, "crm_search_contacts", { query: callerE164, limit: MAX_SLOTS, ...(cursor !== undefined && { cursor }) });
      const parsed = contactsShape.safeParse(payload);
      if (!parsed.success) throw new AgendaError("unavailable", "crm_search_contacts answered out of shape");
      for (const contact of parsed.data.contacts) {
        if (contact.phone !== null && toE164(contact.phone) === callerE164) matches.add(contact.id);
      }
      if (matches.size > 1) throw new AgendaError("refused", "more than one contact with the caller number", "ambiguous_contact");
      const next = parsed.data.has_more === true ? parsed.data.cursor : null;
      if (next === null || next === undefined) break;
      // Too many pages. A matching contact may appear on a later page, and creating one could
      // duplicate it.
      if (page === MAX_CONTACT_PAGES) throw new AgendaError("refused", "too many partial matches for the caller number", "ambiguous_contact");
      cursor = next;
    }
    const [only] = matches;
    if (only !== undefined) return only;
    return createContact(deadline, callerE164);
  }

  async function createContact(deadline: number, callerE164: string): Promise<string> {
    const timeoutMs = remainingMs(deadline, "open-with-contact");
    const response = await safeFetch(
      new URL("/api/v1/conversations/open-with-contact", base).toString(),
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
        body: JSON.stringify({ phone_number: callerE164, ...(config.channelSessionId !== undefined && { channel_session_id: config.channelSessionId }) }),
      },
      { ...net, timeoutMs, redirect: "error" },
    );
    if (!response.ok) throw new AgendaError("unavailable", `open-with-contact answered HTTP ${response.status}`);
    let payload: unknown;
    try {
      payload = JSON.parse(response.body) as unknown;
    } catch {
      throw new AgendaError("unavailable", "open-with-contact answered something that is not JSON");
    }
    const parsed = openedShape.safeParse(payload);
    if (!parsed.success) throw new AgendaError("unavailable", "open-with-contact answered out of shape");
    return parsed.data.data.contact_id;
  }

  return {
    async freeSlots(request: FreeSlotsRequest): Promise<AgendaFreeSlots> {
      const deadline = startOperation();
      return guard(false, async () => {
        const { slug } = await serviceOf(deadline, request.serviceType);
        const from = new Date(request.from).getTime();
        const to = new Date(request.to).getTime();
        // The CRM counts days from now in the calendar's time zone. The client never derives `dia`
        // from a UTC instant. It asks for enough days to cover the window and filters by instant.
        const days = Math.min(MAX_DAYS_AHEAD, Math.max(1, Math.ceil((to - deps.clock.now().getTime()) / DAY_MS)));
        const payload = await call(deadline, "crm_find_free_slots", {
          event_type_slug: slug,
          dias_a_frente: days,
          limite: MAX_SLOTS,
        });
        const parsed = freeSlotsShape.safeParse(payload);
        if (!parsed.success) throw refusalOf("crm_find_free_slots", payload, false);
        const agenda = parsed.data;
        if (!agenda.publicou_horarios) throw new AgendaError("refused", "schedule not published", "not_published");

        const slots = agenda.horarios
          .filter((slot) => {
            const at = new Date(slot.inicio).getTime();
            return at >= from && at < to;
          })
          .map((slot) => ({ startsAt: slot.inicio, endsAt: slot.fim }));
        const provisional = agenda.fuso_suposto || agenda.agenda_externa_nunca_lida;
        rememberProvisional(request.callId, provisional);
        return { timezone: agenda.fuso_da_regra, slots, hasMore: agenda.ha_mais, provisional };
      });
    },

    async book(request: BookRequest): Promise<AgendaAppointment> {
      // One deadline for the entire booking. Each request uses the remaining time.
      const deadline = startOperation();
      const service = await guard(false, () => serviceOf(deadline, request.serviceType));
      const contactId = await guard(false, () => contactOf(deadline, request.callerE164));
      // The write request goes out from here. A failure other than an explicit refusal leaves the
      // outcome uncertain.
      return guard(true, async () => {
        const payload = await call(
          deadline,
          "crm_book_appointment",
          { event_type_slug: service.slug, starts_at: request.startsAt, contact_id: contactId },
          true,
          { "Idempotency-Key": newKey() },
        );
        const parsed = bookedShape.safeParse(payload);
        if (!parsed.success) throw refusalOf("crm_book_appointment", payload, true);
        const provisional = provisionalByCall.get(request.callId) === true;
        return {
          id: parsed.data.compromisso.id,
          startsAt: parsed.data.compromisso.starts_at,
          awaitingConfirmation: parsed.data.aguarda_confirmacao || provisional,
        };
      });
    },

    async reschedule(request: RescheduleRequest): Promise<AgendaAppointment> {
      // The CRM does not forward the idempotency key for rescheduling, so never retry rescheduling.
      const deadline = startOperation();
      return guard(true, async () => {
        const payload = await call(deadline, "crm_reschedule_appointment", { appointment_id: request.appointmentId, new_starts_at: request.startsAt }, true);
        const parsed = rescheduledShape.safeParse(payload);
        if (!parsed.success) throw refusalOf("crm_reschedule_appointment", payload, true);
        const appointment = parsed.data.compromisso;
        const startsAt = "starts_at" in appointment && typeof appointment.starts_at === "string" ? appointment.starts_at : request.startsAt;
        return { id: appointment.id, startsAt, awaitingConfirmation: provisionalByCall.get(request.callId) === true };
      });
    },
  };
}

/**
 * Errors return as `AgendaError`. Before writing, use `unavailable`. Once the write request goes
 * out, only an HTTP 4xx refusal remains `unavailable` because the CRM never executed the write.
 * Other failures are `uncertain`.
 */
async function guard<T>(writing: boolean, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AgendaError) throw error;
    const name = error instanceof Error ? error.name : "unknown";
    if (writing && !(error instanceof McpHttpError && error.status >= 400 && error.status < 500)) {
      throw new AgendaError("uncertain", `write did not finish: ${name}`);
    }
    throw new AgendaError("unavailable", error instanceof McpHttpError ? `HTTP ${error.status}` : `request failed: ${name}`);
  }
}
