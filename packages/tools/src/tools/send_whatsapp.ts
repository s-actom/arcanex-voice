import { spokenLanguageOf, toE164, type SpokenLanguage } from "@deskvoice/core";
import { z } from "zod";
import { askApproval } from "../approval";
import { WahaError } from "../connectors/waha";
import { loadWhatsAppConnector, sendWhatsApp, TRUST_CALLER_ID_KEY } from "../connectors/whatsapp";
import { defineTool } from "../define-tool";
import { configSecretKey, type ToolDeps } from "../deps";
import { readSetting } from "../settings";
import type { ToolContext, ToolResult } from "../types";

/** Per-call message limit. Calls do not need more and the cap limits the impact of abuse. */
export const MAX_WHATSAPP_PER_CALL = 5;
/**
 * Per-call confirmation request limit. Count attempts because each alerts the team even when it is
 * denied or expires. The send limit does not cover denied requests (issue 273). Matches the value
 * for `request_approval` in `runTool`.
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
  /** Sends already made by this process for this call. */
  sent: number;
  /** Confirmation requests already made by this process for this call. */
  asked: number;
  lastAt: number;
}
const sendsByCall = new Map<string, CallSends>();

/**
 * Serialize sends per call. The model can ask for multiple sends in parallel, and counting then
 * sending without a queue could let them all pass the same limit. `ctx.q` commits each query, so a
 * transaction lock will not work here. `sent` covers the gap between sending and writing
 * `tool_result`, which `runTool` does after the tool returns. Keep the entry for a minute after it
 * goes idle so the count is available until the database reflects the sends.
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
  /** Number of the person on the line, or `null` if the call has no usable number. */
  number: string | null;
}

/** The person on the line is the caller on an inbound call and the destination on an outbound call. */
async function lineOf(ctx: ToolContext): Promise<Line> {
  const call = await ctx.q.one<{ direction: "inbound" | "outbound"; from_e164: string | null; to_e164: string | null }>(
    "select direction, from_e164, to_e164 from calls where id = $1",
    [ctx.callId],
  );
  if (!call) return { inbound: true, number: null };
  const raw = call.direction === "inbound" ? call.from_e164 : call.to_e164;
  // Treat non-phone values as no number. Never use them as a destination as given.
  return { inbound: call.direction === "inbound", number: raw === null ? null : toE164(raw) };
}

async function isTeamNumber(ctx: ToolContext, e164: string): Promise<boolean> {
  // The installation support link (`kind = 'support'`) is outside the team and cannot be a
  // destination.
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
        // Treat caller speech as untrusted input. Use the call's own number or a number registered
        // to the team. The model cannot choose based only on what it heard.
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

        // Inbound caller ID can be spoofed, letting someone pose as another number and request a
        // message to it. Unless the operator marks the inbound number trusted, a human confirms the
        // destination and text. This risk does not apply to a number the system dialed or a team
        // number.
        if (!team && line.inbound && (await readSetting(ctx.q, TRUST_CALLER_ID_KEY)) !== true) {
          // Serialize sends in this call (`serialized`). When the next request arrives, the prior
          // one has already written `approval_requested` with `tool`. `asked` covers writes that
          // did not reach the database.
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
          // Use a specific message for the caller when a number has no WhatsApp. Other failures,
          // including a disconnected session or WAHA downtime, reach `runTool`, which logs the
          // reason in the event.
          if (!(error instanceof WahaError && error.code === "number_not_on_whatsapp")) throw error;
          return refused(`${to} is not registered with WhatsApp. Nothing was sent. Tell the caller and share the information aloud. If they have another number, use create_task for the team to follow up.`);
        }
        sends.sent += 1;
        // Record on the timeline for the operator that the message went out without WhatsApp
        // confirming the address.
        const unverified = addressVerified ? "" : " (WhatsApp could not verify the address for this number before sending, so the message used the number as provided.)";
        return { ok: true, message: `The WhatsApp message was sent. Tell the caller and ask them to check it.${unverified}`, data: { to, addressVerified } };
      }),
  });
}

export default createSendWhatsApp();
