import { recordEvent } from "@deskvoice/core";
import { z } from "zod";
import { defineTool } from "../define-tool";

/** Só o teclado de um telefone, e pouco: menu de URA é uma ou duas teclas, não uma sequência longa. */
const DIGITS = /^[0-9*#A-D]{1,8}$/;

export default defineTool({
  name: "send_dtmf",
  description:
    "Presses the specified keys on an automated phone menu. Use only after hearing the options and identifying the correct choice. Listen to the response before speaking. Never guess a menu option or use this tool to end the call. Use end_call to hang up.",
  inputSchema: z.object({
    digits: z
      .string()
      .regex(DIGITS, "Use de 1 a 8 caracteres entre 0-9, *, # e A-D.")
      .describe("The keys in order. Example: \"1\" for the first option, \"0123\" for a code."),
  }),
  async run(input, ctx) {
    if (!ctx.telephony.sendDtmf) {
      return {
        ok: false,
        message:
          "This call has no telephone connection that can send keypad tones. Ask the caller to choose the menu option themselves.",
      };
    }
    await ctx.telephony.sendDtmf(input.digits);
    await recordEvent(ctx.q, ctx.callId, "dtmf_sent", { digits: input.digits }, ctx.clock.now());
    return {
      ok: true,
      message: `Sent keys ${input.digits}. Wait to hear the menu response before speaking.`,
      data: { digits: input.digits },
    };
  },
});
