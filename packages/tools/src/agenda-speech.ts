import { type SpokenLanguage, spokenLanguageOf } from "@deskvoice/core";
import { AgendaError, type AgendaRefusal } from "./connectors/agenda";

/**
 * Shared calendar messages. All three tools say the same thing when no calendar is connected or the
 * calendar does not respond. `outcome` states what did not happen, such as "the appointment was not
 * booked" or "available times were not checked." `spokenLanguageOf` in `@deskvoice/core` selects
 * the agent's language, as it does for the voicemail notice and the greeting on an agent handoff.
 * Language prefixes count (`en-US` speaks English). If the messages do not cover the language, use
 * the product default.
 */

/** This PBX has no calendar client connected yet. The connector is the next slice. */
export function agendaNotWired(outcome: string): string {
  return (
    `Scheduling is not configured, and ${outcome}. Tell the caller ` +
    "you cannot access the schedule now. Offer to take a message for the team to call back " +
    "(create_task) or transfer to a person (transfer_to_human)."
  );
}

/**
 * The calendar returned an error or failed to respond. The call continues without making a false
 * promise.
 */
export function agendaUnavailable(outcome: string): string {
  return (
    `The scheduling service did not respond, and ${outcome}. Tell the caller you could not ` +
    "complete the request now. Offer to take a message for a callback (create_task) or transfer " +
    "to a person (transfer_to_human). Do not say the appointment is booked."
  );
}

/**
 * A agenda respondeu e recusou: nada foi gravado. Cada motivo diz ao modelo o que fazer em seguida; o
 * texto do outro sistema nunca chega aqui.
 */
export function agendaRefused(refusal: AgendaRefusal, outcome: string): string {
  switch (refusal) {
    case "unknown_service":
      return (
        `This service type is not in the schedule, and ${outcome}. Ask which service the caller wants, ` +
        "using its configured name, or take a message for a callback (create_task)."
      );
    case "not_published":
      return (
        `The schedule has no published times for this service, and ${outcome}. Do not say it is fully booked ` +
        "or invent a time. Tell the caller the team will confirm the time and take a message (create_task)."
      );
    case "slot_unavailable":
      return (
        `This time is no longer available, and ${outcome}. Call agenda_horarios_livres again and offer one of the ` +
        "times it returns. Do not offer the previous time again."
      );
    case "appointment_not_found":
      return (
        `This appointment was not found or is managed in another system, and ${outcome}. Do not retry. ` +
        "Take a message for a callback (create_task)."
      );
    case "ambiguous_contact":
      return (
        `More than one contact shares the caller’s number, and ${outcome}. Tell the caller the team will confirm the time ` +
        "and take a message (create_task) including their chosen date and time. Do not retry."
      );
    case "other":
      return agendaUnavailable(outcome);
  }
}

/**
 * The write request went out, but the calendar did not respond in time and may have saved it. The
 * message leaves the outcome open for the team to check. `what` names what may have been saved,
 * such as "the appointment" or "the rescheduling request."
 */
export function agendaUncertain(what: string): string {
  return (
    `It is unclear whether ${what} was recorded. Tell the caller you could not ` +
    "confirm it and the team will check and get back to them. Do not say it was or was not booked, " +
    "and do not call the tool again."
  );
}

/** The call has no usable caller number because it was withheld or absent. */
export function agendaNoCallerNumber(): string {
  return (
    "The caller’s number is hidden or unavailable, and the appointment was not booked. " +
    "Tell the caller that the team will confirm the time and take a message (create_task) with their chosen date and time " +
    "and a contact number if they choose to provide one."
  );
}

/** Maps each calendar failure to a spoken message and a tool result. */
export function agendaFailure(error: unknown, outcome: string, what: string): { ok: false; message: string; outcome?: "unknown" } {
  if (error instanceof AgendaError && error.kind === "uncertain") return { ok: false, message: agendaUncertain(what), outcome: "unknown" };
  if (error instanceof AgendaError && error.kind === "refused") return { ok: false, message: agendaRefused(error.refusal, outcome) };
  return { ok: false, message: agendaUnavailable(outcome) };
}

/**
 * What the agent says while the calendar works. The engine speaks `ctx.say` verbatim, so the text
 * is already in the agent's language.
 */
export const AGENDA_WAIT_LINES: Readonly<Record<SpokenLanguage, Readonly<Record<"checking" | "booking" | "rescheduling", string>>>> = {
  "pt-BR": {
    checking: "Um instante, estou conferindo a agenda.",
    booking: "Um instante, estou marcando.",
    rescheduling: "Um instante, estou remarcando.",
  },
  en: {
    checking: "One moment, I'm checking the schedule.",
    booking: "One moment, I'm booking that for you.",
    rescheduling: "One moment, I'm rescheduling that for you.",
  },
  es: {
    checking: "Un momento, estoy revisando la agenda.",
    booking: "Un momento, estoy agendando.",
    rescheduling: "Un momento, estoy cambiando la cita.",
  },
};

export function agendaWaitLine(kind: "checking" | "booking" | "rescheduling", language: string): string {
  return AGENDA_WAIT_LINES[spokenLanguageOf(language)][kind];
}

/**
 * The appointment time for the agent to read aloud. Give the weekday, date, and time in the
 * calendar policy's time zone and use the agent's language. Use the 12-hour clock in English, as
 * spoken in the US, and the 24-hour clock in Portuguese and Spanish. The CRM provides ISO dates.
 * This formats them without reading the clock.
 */
export function speakSlot(startsAt: string, timezone: string, language: string): string {
  const lang = spokenLanguageOf(language);
  return new Intl.DateTimeFormat(lang, {
    timeZone: timezone,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    // Use "9:00 AM" in English, without an unspoken leading zero. Portuguese and Spanish keep
    // "09:00".
    hour: lang === "en" ? "numeric" : "2-digit",
    minute: "2-digit",
    hour12: lang === "en",
  }).format(new Date(startsAt));
}
