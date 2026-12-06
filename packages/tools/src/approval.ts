import { enqueueTask, recordEvent, storableJsonText, type ApprovalOutcome } from "@deskvoice/core";
import { notifyHumans } from "./notify";
import { readSetting } from "./settings";
import type { ToolContext } from "./types";

export interface ApprovalRequest {
  question: string;
  context: string;
  defaultOnTimeout: "approved" | "denied";
  timeoutSeconds: number;
  /** What the agent says to the caller while waiting. */
  say: string;
  /**
   * The calling tool, when it is different from `request_approval`. Include it in
   * `approval_requested` so that tool can count its own requests.
   */
  tool?: string;
  /**
   * The approval budget charged by this request when several tools share the same budget, as MCP
   * tools do. Include it in `approval_requested`.
   */
  budget?: string;
}

export interface ApprovalAnswer {
  approvalId: string;
  outcome: ApprovalOutcome;
  /** The effective outcome: the human decision, or the default if no one responds. */
  decision: "approved" | "denied";
}

export const APPROVAL_DEFAULT_KEY = "approvals.default_on_timeout";

/**
 * The operator decides what happens when nobody responds. If the model could choose, a caller could
 * ask it to treat silence as approval. A missing or invalid setting means deny.
 */
export async function operatorDefaultOnTimeout(ctx: ToolContext): Promise<"approved" | "denied"> {
  return (await readSetting(ctx.q, APPROVAL_DEFAULT_KEY)) === "approved" ? "approved" : "denied";
}

/**
 * Asks a human while the caller waits, creates the approval request, alerts the team, and records
 * `approval_requested` and `approval_decided`. Both `request_approval` and any other tool that
 * requires human confirmation use this mechanism.
 */
export async function askApproval(ctx: ToolContext, request: ApprovalRequest): Promise<ApprovalAnswer> {
  const timeoutMs = request.timeoutSeconds * 1000;
  const expiresAt = new Date(ctx.clock.now().getTime() + timeoutMs);
  const approval = await ctx.q.one<{ id: string }>(
    "insert into approvals (organization_id, call_id, question, context, default_on_timeout, expires_at) values ($1, $2, $3, $4, $5, $6) returning id",
    [ctx.organizationId, ctx.callId, request.question, storableJsonText({ text: request.context }), request.defaultOnTimeout, expiresAt],
  );
  if (!approval) throw new Error("Approval was not created");
  // Schedule expiration so the request cannot stay pending if the call drops before the tool expires it.
  await enqueueTask(ctx.q, { kind: "expire_approval", payload: { approvalId: approval.id }, callId: ctx.callId, runAt: expiresAt });

  const { withheld } = await notifyHumans(ctx, `Approval requested during a call: ${request.question}\n\n${request.context}`, { whatsapp: true });
  await recordEvent(
    ctx.q,
    ctx.callId,
    "approval_requested",
    { approvalId: approval.id, question: request.question, context: request.context, defaultOnTimeout: request.defaultOnTimeout, expiresAt: expiresAt.toISOString(), ...(request.tool !== undefined && { tool: request.tool }), ...(request.budget !== undefined && { budget: request.budget }), ...(withheld.length > 0 && { withheld }) },
    ctx.clock.now(),
  );
  ctx.say(request.say);

  let outcome = await ctx.waitForApproval(approval.id, timeoutMs);
  if (outcome === "expired") {
    // Expires only a request that is still pending. The `expire_approval` routine may already have
    // run, or a person may have decided at the last moment. The person's decision takes precedence.
    await ctx.q.exec("update approvals set status = 'expired', decided_at = $2 where id = $1 and status = 'pending'", [approval.id, ctx.clock.now()]);
    const current = await ctx.q.one<{ status: ApprovalOutcome }>("select status from approvals where id = $1", [approval.id]);
    if (current) outcome = current.status;
  }

  const decision = outcome === "expired" ? request.defaultOnTimeout : outcome;
  await recordEvent(ctx.q, ctx.callId, "approval_decided", { approvalId: approval.id, outcome, decision }, ctx.clock.now());
  return { approvalId: approval.id, outcome, decision };
}
