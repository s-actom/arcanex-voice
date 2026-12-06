import { toE164 } from "@deskvoice/core";
import { z } from "zod";
import { agendaFailure, agendaNoCallerNumber, agendaNotWired, agendaWaitLine } from "../agenda-speech";
import { defineTool } from "../define-tool";
import type { ToolDeps } from "../deps";
import type { ToolContext } from "../types";

/**
 * The appointment is for the number in the call record in E.164: the caller for inbound calls, the
 * destination for outbound. Do not use a model argument. A withheld or unnormalizable number (such
 * as a WhatsApp call's `@lid`) returns `null`.
 */
async function callerOf(ctx: ToolContext): Promise<string | null> {
  const call = await ctx.q.one<{ direction: "inbound" | "outbound"; from_e164: string | null; to_e164: string | null }>(
    "select direction, from_e164, to_e164 from calls where id = $1",
    [ctx.callId],
  );
  const raw = call === null ? null : call.direction === "inbound" ? call.from_e164 : call.to_e164;
  return raw === null ? null : toE164(raw);
}

export function createAgendaMarcar(deps: ToolDeps = {}) {
  return defineTool({
    name: "agenda_marcar",
    available: deps.agenda !== undefined,
    description:
      "Books an appointment after the caller confirms the date and time aloud. Read the date and time and wait for a yes before calling. The tool writes only with `confirmed: true`. Use the exact time returned by agenda_horarios_livres. Use agenda_remarcar to change an existing appointment. Do not book a time in the past or call twice for the same request.",
    inputSchema: z.object({
      service_type: z.string().min(1).max(200).describe("The service type as configured in the schedule."),
      starts_at: z.iso
        .datetime({ offset: true })
        .describe("The chosen time in ISO 8601 with a time zone, exactly as returned by agenda_horarios_livres."),
      confirmed: z
        .boolean()
        .describe("Pass `true` only after reading out the date and time and hearing the caller confirm. Otherwise, nothing is saved."),
    }),
    async run(input, ctx) {
      if (input.confirmed !== true) {
        return {
          ok: false,
          noEffect: true,
          message:
            "Nothing was booked because the caller has not confirmed. Read the date and time, ask permission to book, " +
            "and call again with confirmed=true only after they say yes.",
        };
      }

      const client = deps.agenda;
      if (!client) return { ok: false, noEffect: true, message: agendaNotWired("the appointment was not booked") };

      if (new Date(input.starts_at).getTime() <= ctx.clock.now().getTime()) {
        return {
          ok: false,
          noEffect: true,
          message:
            "That time has passed and nothing was booked. Check the date and time with the caller and look up available times again.",
        };
      }

      const callerE164 = await callerOf(ctx);
      if (callerE164 === null) return { ok: false, noEffect: true, message: agendaNoCallerNumber() };

      ctx.say(agendaWaitLine("booking", ctx.language));
      try {
        const appointment = await client.book({
          serviceType: input.service_type,
          startsAt: input.starts_at,
          callerE164,
          callId: ctx.callId,
        });
        return {
          ok: true,
          message: appointment.awaitingConfirmation
            ? "The chosen time was set aside. Tell the caller you set aside their chosen date and time " +
              "and the team will confirm it. Do not say it is confirmed, reserved or guaranteed. " +
              "Keep the appointment ID in case the caller needs to reschedule."
            : "Appointment booked. Confirm the date and time aloud and tell the caller it is reserved. " +
              "Keep the appointment ID in case the caller needs to reschedule.",
          data: { appointmentId: appointment.id, startsAt: appointment.startsAt, awaitingConfirmation: appointment.awaitingConfirmation },
        };
      } catch (error) {
        return agendaFailure(error, "the appointment was not booked", "the appointment");
      }
    },
  });
}

export default createAgendaMarcar();
