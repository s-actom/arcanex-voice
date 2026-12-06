import { z } from "zod";
import { defineTool } from "../define-tool";
import type { RecordingStop, ToolResult } from "../types";

const RESULTS: Record<RecordingStop, ToolResult> = {
  stopped: {
    ok: true,
    message: "Recording stopped at this point and the request was logged. Tell the caller the rest of the call will not be recorded.",
    data: { recording: "stopped" },
  },
  already_stopped: {
    ok: true,
    message: "Recording already stopped earlier in this call and the prior request was logged. Confirm that the conversation is no longer being recorded.",
    data: { recording: "already_stopped" },
  },
  not_recording: {
    ok: true,
    message: "There was no recording to stop and nothing was logged. Tell the caller the conversation is not being recorded.",
    data: { recording: "not_recording" },
  },
};

export default defineTool({
  name: "stop_recording",
  description:
    "Stops recording for the rest of the call. Use only when the caller asks not to be recorded or says they do not want the conversation kept on record. The recording retains the request itself as evidence and cannot resume during this call. Wait for the caller to ask. Tell the caller what the tool reports: either that recording stopped or that there was no active recording.",
  inputSchema: z.object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe("The request not to be recorded, in the caller’s own words. The call history keeps it until the retention period expires."),
  }),
  // O motivo é a fala de quem ligou: fica só em `calls` e no evento da parada, que o prazo de
  // guarda alcança, e não nos argumentos gravados na linha do tempo.
  personalTextArgs: true,
  async run(input, ctx) {
    return RESULTS[await ctx.telephony.pauseRecording(input.reason)];
  },
});
