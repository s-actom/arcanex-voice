import { callerHistory, enqueueTask, type CallerHistory } from "@deskvoice/core";
import { hasWhatsAppConnector } from "./connectors/whatsapp";
import type { ToolContext } from "./types";

/** Notification text by channel. A single string applies to both channels. */
export type NotificationBody = string | { panel: string; whatsapp: string };

/** Maximum follow-up titles in the panel's context line. The total count always includes all items. */
export const CONTEXT_TITLES = 3;

const times = (n: number): string => (n === 1 ? "once" : `${n} times`);
const openFollowUps = (n: number): string => (n === 1 ? "1 open follow-up" : `${n} open follow-ups`);
// The model writes the title. Keep it on one line so a title cannot look like another section of
// the notification.
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Adds a context line to transfer and message notifications, for example "This number has called 3
 * times before; 1 open follow-up: …" (13/11 design, slice 2).
 * - `panel`: includes counts and open follow-up titles. Panel notifications stay inside the
 *   installation.
 * - `whatsapp`: includes counts only. Follow-up titles are model-written free text about the
 *   caller and WhatsApp is external, so titles, notes, and summaries stay inside. Exclude simulated
 *   calls and their follow-ups from both counts and titles. A team member can simulate a call with
 *   a customer's number (#291). A follow-up created in the panel without a call counts. Agent notes
 *   never go in the notification. Return `null` for a call without a number or a number without
 *   earlier calls or follow-ups outside simulations.
 */
export function callerContextLine(history: CallerHistory | null, channel: "panel" | "whatsapp"): string | null {
  if (!history) return null;
  // A simulation is a team test, so it does not count as a prior call from the person.
  const called = history.callCount - history.simulatedCallCount;
  const open = history.openFollowUpCount - history.simulatedOpenFollowUpCount;
  if (called === 0 && open === 0) return null;
  const parts: string[] = [];
  if (called > 0) parts.push(`This number has called ${times(called)}`);
  if (open > 0) {
    const count = called > 0 ? `Open follow-ups (${open} total)` : `This number has ${openFollowUps(open)}`;
    if (channel === "whatsapp") parts.push(count);
    else {
      // `callerHistory` returns real calls first. No titles from simulations appear in this text.
      const titles = history.openFollowUps
        .filter((followUp) => !followUp.simulated)
        .slice(0, CONTEXT_TITLES)
        .map((followUp) => oneLine(followUp.title));
      const more = open - titles.length;
      parts.push(`${count}: ${titles.join(", ")}${more > 0 ? `, and ${more} more` : ""}`);
    }
  }
  return `${parts.join(". ")}.`;
}

/**
 * Notification text per channel, with the caller's context line appended. Reads only the
 * organization's data (`callerHistory` inside `withOrg`) and returns nothing to the model.
 */
export async function withCallerContext(ctx: ToolContext, body: string): Promise<{ panel: string; whatsapp: string }> {
  const history = await callerHistory(ctx.q, ctx.callId);
  const append = (line: string | null): string => (line ? `${body}\n\n${line}` : body);
  return { panel: append(callerContextLine(history, "panel")), whatsapp: append(callerContextLine(history, "whatsapp")) };
}

/** O que `notifyHumans` fez: os canais usados e os que a chamada simulada segurou. */
export interface NotifyOutcome {
  channels: string[];
  /**
   * Channels withheld because the call was simulated (`channel = 'simulated'`). Empty for real
   * calls. The timeline shows which channels would have received the notification.
   */
  withheld: string[];
}

/**
 * Creates notifications for the organization's staff and queues each delivery. Always notify the
 * panel. Notify WhatsApp if requested when a connector exists and someone has a number on file.
 * Simulated calls send nothing outside the installation. Create the panel notification and leave
 * the WhatsApp notification uncreated and unqueued. Include it in `withheld` so the timeline shows
 * what would have been sent.
 */
export async function notifyHumans(ctx: ToolContext, body: NotificationBody, options: { whatsapp: boolean }): Promise<NotifyOutcome> {
  const texts = typeof body === "string" ? { panel: body, whatsapp: body } : body;
  const targets: { channel: "panel" | "whatsapp"; target: string | null }[] = [{ channel: "panel", target: null }];
  const withheld: string[] = [];
  if (options.whatsapp && (await hasWhatsAppConnector(ctx.q))) {
    const users = await ctx.q.many<{ whatsapp_e164: string }>(
      // Notify active `member` links only. Deactivated users no longer belong to the team or
      // receive call data. Installation support links are never notified.
      "select distinct whatsapp_e164 from users where organization_id = $1 and kind = 'member' and whatsapp_e164 is not null and disabled_at is null order by whatsapp_e164",
      [ctx.organizationId],
    );
    if (users.length > 0 && (await isSimulatedCall(ctx))) withheld.push("whatsapp");
    else for (const user of users) targets.push({ channel: "whatsapp", target: user.whatsapp_e164 });
  }

  for (const { channel, target } of targets) {
    const row = await ctx.q.one<{ id: string }>(
      "insert into notifications (organization_id, call_id, channel, target, body, created_at) values ($1, $2, $3, $4, $5, $6) returning id",
      [ctx.organizationId, ctx.callId, channel, target, texts[channel], ctx.clock.now()],
    );
    if (!row) throw new Error(`Notification (${channel}) was not created`);
    await enqueueTask(ctx.q, { kind: "deliver_notification", payload: { notificationId: row.id }, callId: ctx.callId, runAt: ctx.clock.now() });
  }
  return { channels: [...new Set(targets.map((entry) => entry.channel))], withheld };
}

/** The call is a team test if `channel = 'simulated'`. A missing call is not a simulation. */
async function isSimulatedCall(ctx: ToolContext): Promise<boolean> {
  const call = await ctx.q.one<{ channel: string }>("select channel from calls where id = $1", [ctx.callId]);
  return call?.channel === "simulated";
}
