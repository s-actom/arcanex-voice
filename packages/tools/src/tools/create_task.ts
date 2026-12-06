import { FOLLOW_UP_TITLE_MAX, createFollowUp } from "@deskvoice/core";
import { z } from "zod";
import { defineTool } from "../define-tool";
import { TEXT_MAX, tooLong } from "../text-limits";

export default defineTool({
  name: "create_task",
  description:
    "Creates a follow-up task in the dashboard and reminds the assignee when it is due. Use when the caller and agent agree that a person needs to act after the call, such as calling back, sending a document or checking a record. Do not use for matters you can resolve during the call. For urgent matters use notify_human.",
  inputSchema: z.object({
    title: z.string().trim().min(1).max(FOLLOW_UP_TITLE_MAX).describe("One line describing the action. Example: 'Call Maria back about the quote.'"),
    details: z.string().min(1).max(TEXT_MAX.taskDetails, tooLong(TEXT_MAX.taskDetails)).describe(`What the assignee needs to know: who called, their phone number and what you agreed on. Up to ${TEXT_MAX.taskDetails} characters.`),
    due_in_minutes: z.number().int().min(0).max(43_200).optional().describe("Minutes from now until the task is due and the assignee is reminded. Omit for a task that is due immediately."),
  }),
  // The title and details are about the caller. Store them only in the follow-up, where retention
  // and export can reach them. Keep them out of the timeline's recorded arguments.
  personalTextArgs: true,
  async run(input, ctx) {
    const now = ctx.clock.now();
    const dueAt = new Date(now.getTime() + (input.due_in_minutes ?? 0) * 60_000);
    // Records `follow_up_created` on the timeline with the ID and no personal text.
    const followUp = await createFollowUp(ctx.q, { callId: ctx.callId, agentId: ctx.agentId, title: input.title, details: input.details, dueAt }, now);
    return {
      ok: true,
      message: "The follow-up task was created. Tell the caller you noted their request. Only promise a time if you agreed on one.",
      data: { followUpId: followUp.id, taskId: followUp.taskId },
    };
  },
});
