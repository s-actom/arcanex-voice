import { z } from "zod";
import { defineTool } from "../define-tool";
import { TEXT_MAX, tooLong } from "../text-limits";

export default defineTool({
  name: "end_call",
  description:
    "Ends the call. Use when the caller needs nothing else, asks to end the call or clearly reached the wrong number. Do not use while a question, request or approval is unresolved. Transfer difficult conversations to a person. Pass the goodbye in `farewell` and say it once after the tool returns. The call then ends.",
  inputSchema: z.object({
    reason: z
      .string()
      .min(1)
      .max(TEXT_MAX.endCallReason, tooLong(TEXT_MAX.endCallReason))
      .describe(`One sentence explaining why the call is ending. The call history keeps this text. Up to ${TEXT_MAX.endCallReason} characters.`),
    farewell: z.string().min(1).max(300).optional().describe("The brief, friendly goodbye the caller hears before the call ends."),
  }),
  async run(input, ctx) {
    await ctx.telephony.hangup(input.farewell);
    // If a farewell is set, the model speaks it on receiving this result and the call ends
    // afterward.
    if (input.farewell) return { ok: true, message: `The call will now end. Say this exact goodbye once, without adding anything: "${input.farewell}"` };
    return { ok: true, message: "The call has ended. Say nothing else." };
  },
});
