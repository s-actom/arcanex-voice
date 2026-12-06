import { spokenLanguageOf, toE164, type SpokenLanguage } from "@deskvoice/core";
import { z } from "zod";
import { askApproval } from "../approval";
import { WahaError } from "../connectors/waha";
import { loadWhatsAppConnector, sendWhatsApp, TRUST_CALLER_ID_KEY } from "../connectors/whatsapp";
import { defineTool } from "../define-tool";
import { configSecretKey, type ToolDeps } from "../deps";
import { readSetting } from "../settings";
import type { ToolContext, ToolResult } from "../types";

/** Teto de mensagens por ligação: conversa nenhuma precisa de mais, e limita o estrago de um abuso. */
export const MAX_WHATSAPP_PER_CALL = 5;
/**
 * Teto de pedidos de confirmação por ligação. Conta tentativas, e não envios: cada pedido avisa a
 * equipe, mesmo o que é negado ou expira, e o teto de envios não pega o pedido negado (issue 273).
 * O mesmo número do `request_approval` no `runTool`.
 */
export const MAX_WHATSAPP_APPROVALS_PER_CALL = 3;
export { TRUST_CALLER_ID_KEY };
const CONFIRMATION_TIMEOUT_SECONDS = 120;
const FORGET_AFTER_MS = 60_000;
const CONFIRMATION_WAIT_LINES: Record<SpokenLanguage, string> = {
  "pt-BR": "Um instante, por favor. Estou confirmando o envio da mensagem.",
  en: "One moment, please. I’m checking that I can send the message.",
  es: "Un momento, por favor. Estoy confirmando que puedo enviar el mensaje.",
};

interface CallSends {
  tail: Promise<unknown>;
  queued: number;
  /** Envios que este processo já fez na chamada. */
  sent: number;
  /** Pedidos de confirmação que este processo já fez na chamada. */
  asked: number;
  lastAt: number;
}
const sendsByCall = new Map<string, CallSends>();

/**
 * Um envio de cada vez por chamada: o modelo pode pedir vários em paralelo, e "contar, enviar"
 * sem fila deixaria todos passarem pelo mesmo limite. `ctx.q` confirma cada consulta, então trava
 * de transação não serve aqui.
 *
 * `sent` cobre o intervalo em que o envio já saiu mas o `tool_result` (gravado pelo `runTool`
 * depois que a ferramenta volta) ainda não está no banco. Por isso a entrada não some quando a
 * fila esvazia, e sim depois de um minuto parada, quando o banco já diz a verdade há muito tempo.
 */
function serialized<T>(ctx: ToolContext, fn: (sends: CallSends) => Promise<T>): Promise<T> {
  const now = ctx.clock.now().getTime();
  for (const [callId, sends] of sendsByCall) {
    if (callId !== ctx.callId && sends.queued === 0 && now - sends.lastAt >= FORGET_AFTER_MS) sendsByCall.delete(callId);
  }
  const sends = sendsByCall.get(ctx.callId) ?? { tail: Promise.resolve(), queued: 0, sent: 0, asked: 0, lastAt: now };
  sendsByCall.set(ctx.callId, sends);
  sends.queued += 1;
  const result = sends.tail.then(() => fn(sends));
  sends.tail = result
    .catch(() => undefined)
    .finally(() => {
      sends.queued -= 1;
      sends.lastAt = ctx.clock.now().getTime();
    });
  return result;
}

interface Line {
  inbound: boolean;
  /** Número de quem está na linha, ou `null` se a chamada não tem um número legível. */
  number: string | null;
}

/** Quem está na linha: quem ligou, na chamada recebida; quem foi chamado, na feita. */
async function lineOf(ctx: ToolContext): Promise<Line> {
  const call = await ctx.q.one<{ direction: "inbound" | "outbound"; from_e164: string | null; to_e164: string | null }>(
    "select direction, from_e164, to_e164 from calls where id = $1",
    [ctx.callId],
  );
  if (!call) return { inbound: true, number: null };
  const raw = call.direction === "inbound" ? call.from_e164 : call.to_e164;
  // Valor que não é telefone vale como "sem número": nunca vira destino do jeito que chegou.
  return { inbound: call.direction === "inbound", number: raw === null ? null : toE164(raw) };
}

async function isTeamNumber(ctx: ToolContext, e164: string): Promise<boolean> {
  // O vínculo de suporte da instalação (`kind = 'support'`) não é da equipe: nunca vira destino.
  const users = await ctx.q.many<{ whatsapp_e164: string }>(
    "select whatsapp_e164 from users where organization_id = $1 and kind = 'member' and whatsapp_e164 is not null and disabled_at is null",
    [ctx.organizationId],
  );
  return users.some((user) => toE164(user.whatsapp_e164) === e164);
}

const refused = (message: string): ToolResult => ({ ok: false, message });

export function createSendWhatsApp(deps: ToolDeps = {}) {
  return defineTool({
    name: "send_whatsapp",
    description:
      "Sends a WhatsApp text message with an address, link, appointment confirmation or recap. Omit `to` to send to the caller’s number. Only the caller’s number and team numbers are accepted. For inbound calls, the tool may tell the caller to wait up to two minutes for human approval and then report whether the message was sent. For another number, use request_approval or create_task. Only send what the caller requested or agreed to receive. Each call allows up to five messages and three approval requests.",
    inputSchema: z.object({
      to: z.string().min(1).optional().describe("Omit to send to the caller’s number. Supply a number only to send to a teammate."),
      text: z.string().min(1).max(1000).describe("The message as the recipient will read it, up to 1000 characters."),
    }),
    run: (input, ctx) =>
      serialized(ctx, async (sends) => {
        // O que a pessoa fala na ligação é entrada não confiável: o destino nunca sai só do que o
        // modelo ouviu. Vale o número da própria ligação ou o de alguém da equipe cadastrada.
        const line = await lineOf(ctx);
        let to: string;
        if (input.to === undefined) {
          if (line.number === null) {
            return refused("This call has no identified number. Nothing was sent. Give the caller the information aloud or use create_task to ask the team to send it later.");
          }
          to = line.number;
        } else {
          const requested = toE164(input.to);
          if (requested === null) {
            return refused(`"${input.to}" is not a valid phone number. Nothing was sent. To message the caller, retry without the to field.`);
          }
          to = requested;
        }
        const team = await isTeamNumber(ctx, to);
        if (!team && to !== line.number) {
          return refused(
            "Nothing was sent. Explain that this tool sends only to the caller or a teammate. For another number, use request_approval or create_task.",
          );
        }

        const recorded = await ctx.q.one<{ count: string }>(
          "select count(*) as count from call_events where call_id = $1 and kind = 'tool_result' and payload->>'name' = 'send_whatsapp' and payload->>'ok' = 'true'",
          [ctx.callId],
        );
        if (Math.max(Number(recorded?.count ?? 0), sends.sent) >= MAX_WHATSAPP_PER_CALL) {
          return refused(`Nothing was sent. This call reached its limit of ${MAX_WHATSAPP_PER_CALL} messages. Share the remaining information aloud or use create_task to ask the team to send it later.`);
        }

        const connector = await loadWhatsAppConnector(ctx.q, (deps.secretKey ?? configSecretKey)());
        if (connector === null) {
          return refused(
            "WhatsApp is not configured, so nothing was sent. Tell the caller and share the information aloud. Use create_task if the team needs to follow up.",
          );
        }

        // O número exibido numa ligação recebida pode ser forjado: alguém liga fingindo o número
        // de outra pessoa e faz o agente escrever para ela. Sem o operador declarar que confia
        // nesse número, um humano confirma destino e texto. Número que o próprio sistema discou
        // e número da equipe não têm esse risco.
        if (!team && line.inbound && (await readSetting(ctx.q, TRUST_CALLER_ID_KEY)) !== true) {
          // Os envios desta ligação são um de cada vez (`serialized`): o pedido anterior já gravou o
          // `approval_requested`, com `tool`, quando este chega aqui. `asked` cobre o banco que não gravou.
          const askedBefore = await ctx.q.one<{ count: string }>(
            "select count(*) as count from call_events where call_id = $1 and kind = 'approval_requested' and payload->>'tool' = 'send_whatsapp'",
            [ctx.callId],
          );
          if (Math.max(Number(askedBefore?.count ?? 0), sends.asked) >= MAX_WHATSAPP_APPROVALS_PER_CALL) {
            return refused(
              `Nothing was sent. This call has reached the limit of ${MAX_WHATSAPP_APPROVALS_PER_CALL} approval requests. Share the information aloud or use create_task if the team needs to send it later. Do not retry.`,
            );
          }
          sends.asked += 1;
          const answer = await askApproval(ctx, {
            question: `May I send this WhatsApp message to ${to}, the number shown on this call?\n\n${input.text}`,
            tool: "send_whatsapp",
            context: "The number shown on a call can be spoofed. Approve only if sending this exact message to this number is appropriate.",
            defaultOnTimeout: "denied",
            timeoutSeconds: CONFIRMATION_TIMEOUT_SECONDS,
            say: CONFIRMATION_WAIT_LINES[spokenLanguageOf(ctx.language)],
          });
          if (answer.decision !== "approved") {
            return {
              ok: false,
              message: `${answer.outcome === "denied" ? "The approver declined" : "No one approved the message in time"}. Nothing was sent. Tell the caller, give them the information aloud and use create_task if the team needs to send it later. Do not retry.`,
              data: answer,
            };
          }
        }

        let addressVerified: boolean;
        try {
          ({ addressVerified } = await sendWhatsApp(connector, { to, text: input.text, callId: ctx.callId }, deps));
        } catch (error) {
          // Número sem WhatsApp tem uma fala própria para quem está na linha. As outras falhas (sessão
          // desconectada, WAHA fora do ar) seguem para o `runTool`, que grava o motivo no evento.
          if (!(error instanceof WahaError && error.code === "number_not_on_whatsapp")) throw error;
          return refused(`${to} is not registered with WhatsApp. Nothing was sent. Tell the caller and share the information aloud. If they have another number, use create_task for the team to follow up.`);
        }
        sends.sent += 1;
        // Fica na linha do tempo, para quem opera: a mensagem saiu sem o WhatsApp confirmar o endereço.
        const unverified = addressVerified ? "" : " (WhatsApp could not verify the address for this number before sending, so the message used the number as provided.)";
        return { ok: true, message: `The WhatsApp message was sent. Tell the caller and ask them to check it.${unverified}`, data: { to, addressVerified } };
      }),
  });
}

export default createSendWhatsApp();
