import { recordEvent } from "@deskvoice/core";
import { z } from "zod";
import { defineTool } from "../define-tool";
import { TEXT_MAX, tooLong } from "../text-limits";
import { notifyHumans, withCallerContext } from "../notify";

const URGENCY_LABEL = { low: "Notice", normal: "Notice", high: "URGENT" } as const;

export default defineTool({
  name: "notify_human",
  description:
    "Notifies the team in the dashboard and on WhatsApp if configured. Use for a message, callback request or anything the team needs to know later. Continue without waiting for a reply. Do not use when you need an answer now (request_approval) or the caller asks to speak with someone now (transfer_to_human).",
  inputSchema: z.object({
    message: z.string().min(1).max(TEXT_MAX.notifyMessage, tooLong(TEXT_MAX.notifyMessage)).describe(`A complete message for a teammate who did not hear the call: who called, what they want and what was agreed. Up to ${TEXT_MAX.notifyMessage} characters.`),
    urgency: z.enum(["low", "normal", "high"]).default("normal").describe("Use high only if someone needs to act today."),
  }),
  async run(input, ctx) {
    // The line about prior calls from the number appears only in the notification. Neither the
    // event nor the model response includes it.
    const body = await withCallerContext(ctx, `${URGENCY_LABEL[input.urgency]}: ${input.message}`);
    const { channels, withheld } = await notifyHumans(ctx, body, { whatsapp: true });
    await recordEvent(ctx.q, ctx.callId, "human_notified", { message: input.message, urgency: input.urgency, channels, ...(withheld.length > 0 && { withheld }) }, ctx.clock.now());
    return {
      ok: true,
      message: "The team was notified. Tell the caller and continue. The team will not respond during this call, so do not promise a response time you cannot confirm.",
      data: { channels },
    };
  },
});
