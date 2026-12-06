import { z } from "zod";
import { agendaFailure, agendaNotWired, agendaWaitLine, speakSlot } from "../agenda-speech";
import { defineTool } from "../define-tool";
import type { ToolDeps } from "../deps";

/** Janela padrão quando a pessoa não diz o período: uma semana à frente. */
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Opções que vão na fala: três já é o bastante ao telefone, e a lista completa fica em `data.slots`. */
const SPOKEN_SLOTS = 3;

export function createAgendaHorariosLivres(deps: ToolDeps = {}) {
  return defineTool({
    name: "agenda_horarios_livres",
    available: deps.agenda !== undefined,
    description:
      "Looks up available appointment times for a service type and date range. Use when a caller wants to book or reschedule and needs available times. It returns ISO 8601 times and words in the schedule’s time zone. Read out the weekday and time for up to three options and ask the caller to choose. Offer only returned times. Use agenda_marcar to book after verbal confirmation or agenda_remarcar to change an existing booking.",
    inputSchema: z.object({
      service_type: z
        .string()
        .min(1)
        .max(200)
        .describe("The service type exactly as configured in the schedule. Example: 'Consultation' or 'Site visit for a quote'."),
      from: z.iso
        .datetime({ offset: true })
        .optional()
        .describe("Start of the search window in ISO 8601 with a time zone. Defaults to now."),
      to: z.iso
        .datetime({ offset: true })
        .optional()
        .describe("End of the search window in ISO 8601 with a time zone. Defaults to seven days after the start."),
      duration_minutes: z
        .number()
        .int()
        .min(5)
        .max(24 * 60)
        .optional()
        .describe("Appointment length in minutes if it differs from the service type’s default."),
    }),
    async run(input, ctx) {
      const client = deps.agenda;
      if (!client) return { ok: false, message: agendaNotWired("available times were not looked up") };

      const from = input.from ? new Date(input.from) : ctx.clock.now();
      const to = input.to ? new Date(input.to) : new Date(from.getTime() + DEFAULT_WINDOW_MS);
      if (to.getTime() <= from.getTime()) {
        return {
          ok: false,
          message:
            "The end time must be after the start time. No lookup ran. Correct the window and try again or ask the caller which day they want.",
        };
      }

      ctx.say(agendaWaitLine("checking", ctx.language));
      try {
        const agenda = await client.freeSlots({
          serviceType: input.service_type,
          from: from.toISOString(),
          to: to.toISOString(),
          durationMinutes: input.duration_minutes,
          callId: ctx.callId,
        });

        // Horário provisório: a agenda não pôde ser conferida por inteiro, e a equipe confirma.
        const provisional = agenda.provisional
          ? " These times could not be fully verified. Ask the caller to confirm their choice and explain that the team will verify the time after booking."
          : "";
        const data = { slots: agenda.slots, timezone: agenda.timezone, hasMore: agenda.hasMore, provisional: agenda.provisional };

        if (agenda.slots.length === 0) {
          // Lista cortada não é agenda cheia: o que sobrou pode estar no período pedido.
          const message = agenda.hasMore
            ? `No times were returned for ${input.service_type} in this window. The schedule has more results. ` +
              "Do not say it is fully booked. Ask for a specific day and search a narrower window, or take a message (create_task)."
            : `There are no available times for ${input.service_type} in this window. Offer another window ` +
              "or take a message for a callback (create_task). Do not invent a time.";
          return { ok: true, message, data };
        }

        const spoken = agenda.slots
          .slice(0, SPOKEN_SLOTS)
          .map((slot) => speakSlot(slot.startsAt, agenda.timezone, ctx.language))
          .join("; ");
        return {
          ok: true,
          message:
            `Available times: ${agenda.slots.length} for ${input.service_type} (${agenda.timezone}). ` +
            `Read these out one at a time and ask the caller to choose: ${spoken}. ` +
            "After the caller confirms the date and time aloud, call agenda_marcar with that time and confirmed=true. " +
            "Offer only times from the list." +
            provisional,
          data,
        };
      } catch (error) {
        return agendaFailure(error, "available times were not looked up", "the lookup");
      }
    },
  });
}

export default createAgendaHorariosLivres();
