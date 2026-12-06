import { type SpokenLanguage, spokenLanguageOf } from "@deskvoice/core";
import { AgendaError, type AgendaRefusal } from "./connectors/agenda";

/**
 * As falas da agenda. As três ferramentas dizem a mesma coisa quando a agenda não está ligada ou
 * quando ela não responde; a fala mora aqui para não divergir entre elas.
 *
 * `outcome` é o que deixou de acontecer, na voz do resultado: "o horário não foi marcado",
 * "os horários não foram consultados".
 *
 * O idioma é o do agente, escolhido por `spokenLanguageOf`, em `@deskvoice/core`: o mesmo ponto do
 * aviso da caixa postal e da saudação da passagem entre agentes. O prefixo vale (`en-US` fala
 * inglês) e um idioma que as falas não têm cai no padrão do produto.
 */

/** A agenda ainda não tem cliente ligado nesta central (o conector é a fatia seguinte). */
export function agendaNotWired(outcome: string): string {
  return (
    `Scheduling is not configured, and ${outcome}. Tell the caller ` +
    "you cannot access the schedule now. Offer to take a message for the team to call back " +
    "(create_task) or transfer to a person (transfer_to_human)."
  );
}

/** A agenda respondeu com erro ou não respondeu: a ligação continua, sem promessa falsa. */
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
 * O pedido de escrita saiu e não se sabe se foi gravado (a agenda não respondeu a tempo). A fala não
 * afirma nem nega: a equipe confere. `what` é o que pode ter sido gravado: "o horário", "a remarcação".
 */
export function agendaUncertain(what: string): string {
  return (
    `It is unclear whether ${what} was recorded. Tell the caller you could not ` +
    "confirm it and the team will check and get back to them. Do not say it was or was not booked, " +
    "and do not call the tool again."
  );
}

/** A ligação não tem um número que o cliente possa usar (oculto, ou ligação sem número). */
export function agendaNoCallerNumber(): string {
  return (
    "The caller’s number is hidden or unavailable, and the appointment was not booked. " +
    "Tell the caller that the team will confirm the time and take a message (create_task) with their chosen date and time " +
    "and a contact number if they choose to provide one."
  );
}

/** A tradução de qualquer falha da agenda para a fala e para o resultado da ferramenta. */
export function agendaFailure(error: unknown, outcome: string, what: string): { ok: false; message: string; outcome?: "unknown" } {
  if (error instanceof AgendaError && error.kind === "uncertain") return { ok: false, message: agendaUncertain(what), outcome: "unknown" };
  if (error instanceof AgendaError && error.kind === "refused") return { ok: false, message: agendaRefused(error.refusal, outcome) };
  return { ok: false, message: agendaUnavailable(outcome) };
}

/**
 * O que o agente diz enquanto a agenda trabalha. Vai para `ctx.say`, que o motor fala como está: por
 * isso já sai no idioma do agente, e não como instrução para ele traduzir.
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
 * O horário em palavras, para o agente ler ao telefone: dia da semana, data e hora no fuso da regra
 * da agenda, no idioma do agente. Em inglês a hora sai em 12 horas, como se fala nos EUA; em
 * português e espanhol, em 24. Datas vêm do CRM em ISO; a conversão é só de apresentação e não lê o relógio.
 */
export function speakSlot(startsAt: string, timezone: string, language: string): string {
  const lang = spokenLanguageOf(language);
  return new Intl.DateTimeFormat(lang, {
    timeZone: timezone,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    // "9:00 AM" em inglês, sem o zero que ninguém fala; "09:00" em português e espanhol, como sempre foi.
    hour: lang === "en" ? "numeric" : "2-digit",
    minute: "2-digit",
    hour12: lang === "en",
  }).format(new Date(startsAt));
}
