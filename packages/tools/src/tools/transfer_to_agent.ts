import { z } from "zod";
import { defineTool } from "../define-tool";
import { handoffTargetsOf, MAX_AGENT_HANDOFFS_PER_CALL } from "../handoff";

const sameName = (a: string, b: string): boolean => a.trim().toLocaleLowerCase("und") === b.trim().toLocaleLowerCase("und");
// Instructions display a destination as "Name (label)". The model sometimes copies the entire line,
// as observed on a real OpenAI Realtime call. Accept the name and label exactly as listed.
const named = (target: { name: string; roleLabel: string | null }, given: string): boolean =>
  sameName(target.name, given) || (!!target.roleLabel?.trim() && sameName(`${target.name.trim()} (${target.roleLabel.trim()})`, given));

/**
 * Passes the call to another agent in the same organization (13/11 design, slice 4a, section 4.2).
 * This tool checks the destination against the database list. The voice process (`ctx.handoff`)
 * switches the session, counts handoffs, and applies call limits. The session offers the tool
 * automatically if the agent has at least one destination. `personalTextArgs`: reason and summary
 * contain personal text about the caller and stay out of `tool_called`. They live in
 * `agent_handoff`, where retention and deletion at the data subject's request can reach them.
 */
export default defineTool({
  name: "transfer_to_agent",
  description:
    "Hands the call over to another agent so they can continue using their instructions. Use only when the subject belongs to an agent listed as a handoff destination in your instructions. Use transfer_to_human to reach a person and request_approval to get a decision. Tell the caller about the handoff before using this tool. Include everything the next agent needs to know, since they did not hear the conversation.",
  personalTextArgs: true,
  offeredBySession: true,
  inputSchema: z.object({
    agent: z.string().min(1).max(200).describe("The next agent’s name exactly as listed in your instructions."),
    reason: z.string().min(1).max(300).describe("The reason for the handoff, in one sentence."),
    summary: z
      .string()
      .min(1)
      .max(1000)
      .describe("A summary for an agent who has not heard the call: who called, what they want and what has already been done or agreed."),
  }),
  async run(input, ctx) {
    if (!ctx.handoff) {
      return { ok: false, noEffect: true, message: "This call cannot be handed over to another agent. Continue helping the caller." };
    }
    const { self, targets } = await handoffTargetsOf(ctx.q, ctx.agentId);
    const matches = targets.filter((target) => named(target, input.agent));
    const names = targets.map((target) => target.name).join(", ");
    if (matches.length === 0) {
      if (self && sameName(self.name, input.agent)) {
        return { ok: false, noEffect: true, message: `You are already ${self.name}. The call was not handed over. Continue helping the caller.` };
      }
      return {
        ok: false,
        noEffect: true,
        message:
          targets.length === 0
            ? "There are no handoff destinations. Continue helping the caller."
            : `"${input.agent}" is not an available handoff destination. The call was not handed over. Available agents: ${names}.`,
      };
    }
    const [target] = matches;
    if (!target || matches.length > 1) {
      return { ok: false, noEffect: true, message: `More than one agent in your list is named "${input.agent}". The call was not handed over. Continue helping the caller or use transfer_to_human.` };
    }
    const outcome = await ctx.handoff(target, { reason: input.reason, summary: input.summary });
    if (outcome.ok) return { ok: true, message: `${target.name} has taken over the call. Say nothing else.` };
    switch (outcome.problem) {
      case "limit":
        return {
          ok: false,
          noEffect: true,
          message: `This call has reached its limit of ${MAX_AGENT_HANDOFFS_PER_CALL} handoffs and was not handed over. If you cannot resolve the issue, use transfer_to_human.`,
        };
      case "busy":
        return { ok: false, noEffect: true, message: "Another handoff is in progress. This handoff was not made. Wait and do not call the tool again." };
      case "closing":
        return { ok: false, noEffect: true, message: "The call is ending. Do not call any more tools." };
      case "unavailable":
        return {
          ok: false,
          noEffect: true,
          message: `The call could not be handed over to ${target.name}. Tell the caller you will continue helping them. Use transfer_to_human if you cannot resolve the issue.`,
        };
    }
  },
});
