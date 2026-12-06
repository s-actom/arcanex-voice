import { z } from "zod";
import { agendaNotWired, agendaFailure, agendaWaitLine } from "../agenda-speech";
import { defineTool } from "../define-tool";
import type { ToolDeps } from "../deps";

export function createAgendaRemarcar(deps: ToolDeps = {}) {
  return defineTool({
    name: "agenda_remarcar",
    available: deps.agenda !== undefined,
    description:
      "Reschedules an existing appointment after the caller confirms the new date and time aloud. Use the appointment ID returned by agenda_marcar or provided by the operator. Read the new date and time and wait for a yes before calling. The tool writes only with `confirmed: true`. Use agenda_marcar for new appointments. Do not use this tool to cancel or move an appointment to a time in the past.",
    inputSchema: z.object({
      appointment_id: z
        .string()
        .min(1)
        .describe("The appointment ID from agenda_marcar or the agent’s instructions."),
      starts_at: z.iso
        .datetime({ offset: true })
        .describe("The new time in ISO 8601 with a time zone, exactly as returned by agenda_horarios_livres."),
      confirmed: z
        .boolean()
        .describe("Pass `true` only after reading out the new date and time and hearing the caller confirm. Otherwise, nothing changes."),
    }),
    async run(input, ctx) {
      if (input.confirmed !== true) {
        return {
          ok: false,
          noEffect: true,
          message:
            "Nothing was rescheduled because the caller has not confirmed. Read the new date and time, ask permission to change it, " +
            "and call again with confirmed=true only after they say yes.",
        };
      }

      const client = deps.agenda;
      if (!client) return { ok: false, noEffect: true, message: agendaNotWired("the appointment was not rescheduled") };

      if (new Date(input.starts_at).getTime() <= ctx.clock.now().getTime()) {
        return {
          ok: false,
          noEffect: true,
          message:
            "That time has passed and nothing was rescheduled. Check the date and time with the caller and look up available times again.",
        };
      }

      ctx.say(agendaWaitLine("rescheduling", ctx.language));
      try {
        const appointment = await client.reschedule({
          appointmentId: input.appointment_id,
          startsAt: input.starts_at,
          callId: ctx.callId,
        });
        return {
          ok: true,
          message: appointment.awaitingConfirmation
            ? "The new time was set aside. Tell the caller you set aside the new date and time " +
              "and the team will confirm it. Do not say it is confirmed or guaranteed."
            : "Appointment rescheduled. Confirm the new date and time aloud and tell the caller the previous appointment was moved.",
          data: { appointmentId: appointment.id, startsAt: appointment.startsAt, awaitingConfirmation: appointment.awaitingConfirmation },
        };
      } catch (error) {
        return agendaFailure(error, "the appointment was not rescheduled", "the reschedule request");
      }
    },
  });
}

export default createAgendaRemarcar();
