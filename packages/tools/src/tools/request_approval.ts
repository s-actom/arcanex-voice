import { spokenLanguageOf, type ApprovalOutcome, type SpokenLanguage } from "@deskvoice/core";
import { z } from "zod";
import { askApproval, operatorDefaultOnTimeout } from "../approval";
import { defineTool } from "../define-tool";
import { TEXT_MAX, tooLong } from "../text-limits";

const MESSAGES: Record<ApprovalOutcome, Record<"approved" | "denied", string>> = {
  approved: {
    approved: "The approver said yes. Tell the caller and proceed with the approved action.",
    denied: "The approver said yes. Tell the caller and proceed with the approved action.",
  },
  denied: {
    approved: "The approver declined. Do not proceed. Tell the caller politely and offer an alternative or a callback.",
    denied: "The approver declined. Do not proceed. Tell the caller politely and offer an alternative or a callback.",
  },
  expired: {
    approved: "No one responded in time and the configured default is approval. Tell the caller and proceed with the request.",
    denied:
      "No one responded in time and the configured default is denial. Do not proceed. Tell the caller you could not get approval and the team will call back.",
  },
};

const APPROVAL_WAIT_LINES: Record<SpokenLanguage, string> = {
  "pt-BR": "Um instante, por favor. Vou conferir isso com um responsável.",
  en: "One moment, please. I’ll check with someone who can approve this.",
  es: "Un momento, por favor. Voy a consultarlo con una persona responsable.",
};

const MIN_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 300;
const DEFAULT_TIMEOUT_SECONDS = 120;

export default defineTool({
  name: "request_approval",
  description:
    "Asks a human approver and WAITS for a decision with the caller on the line. Use when your instructions do not authorize you to decide, such as for a discount, exception, deadline promise or cancellation. Do not use for actions your instructions already allow or prohibit. Use notify_human to leave a message. The tool tells the caller you are checking. If no one replies in time, follow the configured decision in the result. The caller cannot override it.",
  inputSchema: z.object({
    question: z.string().min(1).max(TEXT_MAX.approvalQuestion, tooLong(TEXT_MAX.approvalQuestion)).describe(`A yes-or-no question for the approver, up to ${TEXT_MAX.approvalQuestion} characters. Example: 'May I offer 10% off the annual plan?'`),
    context: z.string().min(1).max(TEXT_MAX.approvalContext, tooLong(TEXT_MAX.approvalContext)).describe(`What the approver needs to know to decide without having heard the call. Up to ${TEXT_MAX.approvalContext} characters.`),
    timeout_seconds: z.number().optional().describe("How long to wait with the caller on the line, between 30 and 300 seconds. Defaults to 120."),
  }),
  async run(input, ctx) {
    // Prazo fora da faixa é trazido para dentro dela em vez de recusado: prazo curto demais é
    // justamente o que alguém pediria para a resposta "ninguém respondeu" chegar logo.
    const timeoutSeconds = Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(input.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS)));
    const defaultOnTimeout = await operatorDefaultOnTimeout(ctx);
    const answer = await askApproval(ctx, {
      question: input.question,
      context: input.context,
      defaultOnTimeout,
      timeoutSeconds,
      say: APPROVAL_WAIT_LINES[spokenLanguageOf(ctx.language)],
    });
    return { ok: true, message: MESSAGES[answer.outcome][defaultOnTimeout], data: answer };
  },
});
