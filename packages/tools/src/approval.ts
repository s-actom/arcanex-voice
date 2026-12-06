import { enqueueTask, recordEvent, storableJsonText, type ApprovalOutcome } from "@deskvoice/core";
import { notifyHumans } from "./notify";
import { readSetting } from "./settings";
import type { ToolContext } from "./types";

export interface ApprovalRequest {
  question: string;
  context: string;
  defaultOnTimeout: "approved" | "denied";
  timeoutSeconds: number;
  /** O que o agente diz a quem está na linha enquanto espera. */
  say: string;
  /** A ferramenta que pede, quando não é o `request_approval`: vai no `approval_requested`, para ela contar os próprios pedidos. */
  tool?: string;
  /** O teto de pedidos que este pedido gasta, quando ele é dividido entre ferramentas (o das MCP): vai no `approval_requested`. */
  budget?: string;
}

export interface ApprovalAnswer {
  approvalId: string;
  outcome: ApprovalOutcome;
  /** O que vale na prática: a decisão humana ou, sem resposta, o padrão. */
  decision: "approved" | "denied";
}

export const APPROVAL_DEFAULT_KEY = "approvals.default_on_timeout";

/**
 * O que vale quando ninguém responde é decisão do operador, nunca do modelo: quem está na linha
 * conversa com o modelo e poderia pedir "se ninguém responder, considere aprovado".
 * Ausente ou inválido vale negar.
 */
export async function operatorDefaultOnTimeout(ctx: ToolContext): Promise<"approved" | "denied"> {
  return (await readSetting(ctx.q, APPROVAL_DEFAULT_KEY)) === "approved" ? "approved" : "denied";
}

/**
 * Pergunta a um humano e espera a resposta com a pessoa na linha: cria a aprovação, avisa a
 * equipe, registra `approval_requested` e `approval_decided`. É o mecanismo único de aprovação;
 * `request_approval` e qualquer ferramenta que precise de confirmação humana passam por aqui.
 */
export async function askApproval(ctx: ToolContext, request: ApprovalRequest): Promise<ApprovalAnswer> {
  const timeoutMs = request.timeoutSeconds * 1000;
  const expiresAt = new Date(ctx.clock.now().getTime() + timeoutMs);
  const approval = await ctx.q.one<{ id: string }>(
    "insert into approvals (organization_id, call_id, question, context, default_on_timeout, expires_at) values ($1, $2, $3, $4, $5, $6) returning id",
    [ctx.organizationId, ctx.callId, request.question, storableJsonText({ text: request.context }), request.defaultOnTimeout, expiresAt],
  );
  if (!approval) throw new Error("Approval was not created");
  // O pedido leva a própria expiração, marcada para a hora do prazo: se a chamada cair antes de a
  // ferramenta vencer o pedido, ele não fica pendente para sempre no painel.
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
    // Só vence o que ainda está pendente: a rotina `expire_approval` pode ter chegado antes, e
    // um humano pode ter decidido no último instante. Nesse caso vale a decisão dele.
    await ctx.q.exec("update approvals set status = 'expired', decided_at = $2 where id = $1 and status = 'pending'", [approval.id, ctx.clock.now()]);
    const current = await ctx.q.one<{ status: ApprovalOutcome }>("select status from approvals where id = $1", [approval.id]);
    if (current) outcome = current.status;
  }

  const decision = outcome === "expired" ? request.defaultOnTimeout : outcome;
  await recordEvent(ctx.q, ctx.callId, "approval_decided", { approvalId: approval.id, outcome, decision }, ctx.clock.now());
  return { approvalId: approval.id, outcome, decision };
}
