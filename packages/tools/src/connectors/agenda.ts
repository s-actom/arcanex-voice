/**
 * The calendar interface used during a call. Calendar tools accept an injected client
 * (`ToolDeps.agenda`). Tests use a simulated CRM. ARCANEX CRM uses
 * [`deskcomm-agenda.ts`](deskcomm-agenda.ts), which calls the CRM over MCP as specified in decision
 * [`0022`](../../../../docs/decisions/0022-conector-com-o-deskcomm-pelo-mcp.md). Other calendars
 * use the same interface. The calendar provider owns its rules. The client relays the details the
 * call needs, such as tentative times, reservations pending team confirmation, and truncated lists.
 * The model receives ARCANEX Voice's spoken messages, with no text from the external system. Every
 * failure is an `AgendaError`. A client must reject the promise on refusal, HTTP error (including
 * 4xx), or malformed response, since a resolved promise would be read as a confirmed booking.
 */

/** A time offered by the calendar. ISO 8601 timestamps include the time zone offset. */
export interface AgendaSlot {
  startsAt: string;
  endsAt: string;
}

/** O compromisso que a agenda gravou. */
export interface AgendaAppointment {
  id: string;
  startsAt: string;
  /**
   * `true` means the appointment is held pending team approval or the calendar could not be fully
   * checked, for instance because the time zone was assumed or the external calendar was never
   * read. Tell the caller the time has been set aside for the team to confirm. Avoid stating that
   * the booking is confirmed.
   */
  awaitingConfirmation: boolean;
}

/** The lookup returns available times and the time zone used by the calendar policy. */
export interface AgendaFreeSlots {
  timezone: string;
  slots: AgendaSlot[];
  /**
   * `true` means the result omits additional times. A short or empty list does not mean the
   * calendar is full.
   */
  hasMore: boolean;
  /**
   * `true` means the calendar could not be fully checked because it used the default time zone or
   * the external calendar was never read. Offer the time subject to confirmation.
   */
  provisional: boolean;
}

export interface FreeSlotsRequest {
  serviceType: string;
  /** Start of the window in ISO 8601 with a time zone offset. */
  from: string;
  /** Fim da janela, em ISO 8601 com fuso. */
  to: string;
  durationMinutes?: number;
  callId: string;
}

export interface BookRequest {
  serviceType: string;
  startsAt: string;
  /**
   * The client is identified by the number on the call record, already in E.164. The model does not
   * provide it.
   */
  callerE164: string;
  callId: string;
}

export interface RescheduleRequest {
  appointmentId: string;
  startsAt: string;
  callId: string;
}

/**
 * Why the calendar rejected a request. The client maps the external code to one of these values.
 * Unknown codes become `other` and use the generic message.
 */
export type AgendaRefusal =
  /** This appointment type does not exist or cannot be booked. */
  | "unknown_service"
  /**
   * The person taking the appointment has yet to publish availability. The calendar could still
   * have space.
   */
  | "not_published"
  /** The time is no longer available or falls outside business hours. */
  | "slot_unavailable"
  /** The appointment does not exist in this calendar or is managed in another system. */
  | "appointment_not_found"
  /**
   * Multiple contacts match the caller's number. The client does not choose a contact, create one,
   * or book an appointment.
   */
  | "ambiguous_contact"
  | "other";

/**
 * `refused`: the calendar responded and saved nothing. `unavailable`: before any write, the
 * calendar failed to respond or returned malformed data. `uncertain`: a write request went out, but
 * it may or may not have been saved. The message leaves the outcome open and the client does not
 * retry.
 */
export type AgendaErrorKind = "refused" | "unavailable" | "uncertain";

export class AgendaError extends Error {
  override name = "AgendaError";
  constructor(
    readonly kind: AgendaErrorKind,
    /** For logs and the timeline only. Contains no personal data and never reaches the model. */
    detail: string,
    readonly refusal: AgendaRefusal = "other",
  ) {
    super(detail);
  }
}

/** Calendar contract. Its implementation handles the CRM, including HTTP, routes, and tokens. */
export interface AgendaClient {
  freeSlots(request: FreeSlotsRequest): Promise<AgendaFreeSlots>;
  book(request: BookRequest): Promise<AgendaAppointment>;
  reschedule(request: RescheduleRequest): Promise<AgendaAppointment>;
}
