import { recordEvent } from "@deskvoice/core";
import { z } from "zod";
import { defineTool } from "../define-tool";
import { TEXT_MAX, tooLong } from "../text-limits";
import { notifyHumans, withCallerContext } from "../notify";

export default defineTool({
  name: "transfer_to_human",
  description:
    "Transfers the call to a person who receives your summary. Use if the caller asks to speak to someone, the issue is outside your remit, or the caller is upset or in a sensitive situation. Do not use for a question the team must decide (request_approval) or to leave a message (notify_human). Tell the caller about the transfer before using this tool.",
  inputSchema: z.object({
    reason: z.string().min(1).max(TEXT_MAX.transferReason, tooLong(TEXT_MAX.transferReason)).describe(`The reason for the transfer in one sentence, up to ${TEXT_MAX.transferReason} characters.`),
    summary: z
      .string()
      .min(1)
      .max(TEXT_MAX.transferSummary, tooLong(TEXT_MAX.transferSummary))
      .describe(
        `A summary for someone who has not heard the call: who called, what they want and what has already been done or agreed. Up to ${TEXT_MAX.transferSummary} characters.`,
      ),
  }),
  async run(input, ctx) {
    // Sem `transfer_started`: registrar uma transferência que não aconteceu seria falso.
    if (!ctx.telephony.canTransfer) {
      return {
        ok: false,
        message:
          "This channel cannot transfer to a person. Tell the caller the call was not transferred and offer to take a message for a callback using notify_human.",
      };
    }
    const agent = await ctx.q.one<{ transfer_to_e164: string | null }>("select transfer_to_e164 from agents where id = $1", [ctx.agentId]);
    const to = agent?.transfer_to_e164;
    if (!to) {
      return {
        ok: false,
        message:
          "This agent has no transfer number configured, so the call was not transferred. Tell the caller you cannot transfer them and offer to take a message for a callback using notify_human.",
      };
    }
    await recordEvent(ctx.q, ctx.callId, "transfer_started", { to, reason: input.reason, summary: input.summary }, ctx.clock.now());
    // Quem recebe a transferência lê no aviso que o número já ligou. O aviso da transferência é só de painel.
    const body = await withCallerContext(ctx, `Call transferred to ${to}. Reason: ${input.reason}\n\n${input.summary}`);
    await notifyHumans(ctx, body.panel, { whatsapp: false });
    await ctx.telephony.transfer(to);
    return { ok: true, message: "The transfer has started and the recipient received your summary. Say nothing else while the caller is being connected." };
  },
});
