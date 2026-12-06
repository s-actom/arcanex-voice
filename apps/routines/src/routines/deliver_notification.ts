import { MAX_TASK_ATTEMPTS, toE164, withOrg, type NotificationAudience, type OrgQuery } from "@deskvoice/core";
import { loadAllowedWebhooks, loadWhatsAppConnector, postToWebhook, sendWhatsApp } from "@deskvoice/tools";
import { z } from "zod";
import type { Routine, RoutineDeps } from "../types";
import { recordCallerMessageResult } from "./review_call";

const payloadSchema = z.object({ notificationId: z.uuid() });

interface NotificationRow {
  id: string;
  channel: "panel" | "whatsapp" | "webhook";
  target: string | null;
  body: string;
  call_id: string | null;
  status: string;
  audience: NotificationAudience;
}

/** `notifications.error` carries a delivery caveat on a notification that was SENT. */
const UNVERIFIED_ADDRESS = "sent without the WhatsApp service confirming the address of the number (check-exists unavailable)";

/**
 * `notifications.error` for a caller message suppressed because its number was added to the
 * do-not-call list between review and delivery. Keep the number out because the queue and logs also
 * receive this error.
 */
export const ON_DO_NOT_CALL = "not sent: the number is on the do-not-call list";

/** Replacement for the caller's phone number in a delivery error for their message. */
export const CALLER_NUMBER_MARK = "[number]";

/**
 * Removes the caller's number from the message delivery error in both forms a connector can return,
 * `+5531...` and digits only as in WAHA's `chatId` . The error goes to `notifications.error` ,
 * `tasks.last_error` , `task_finished` , and the log. Erasure at the data subject's request also
 * clears the first three. Team notifications retain their original error.
 */
export function withoutCallerNumber(message: string, target: string | null): string {
  if (!target) return message;
  const digits = target.replace(/\D/g, "");
  return [target, digits].filter((form) => form.length > 0).reduce((text, form) => text.split(form).join(CALLER_NUMBER_MARK), message);
}

/**
 * Reads the delivery inputs from the database and returns the send operation, which reports a
 * caveat or `null` . The network call runs outside the transaction so a slow destination cannot
 * hold a database connection.
 */
async function prepare(q: OrgQuery, notification: NotificationRow, deps: RoutineDeps): Promise<() => Promise<string | null>> {
  const { channel, target } = notification;
  // A dashboard notification is already where the dashboard reads it. Delivery only marks it sent.
  if (channel === "panel") return async () => null;
  if (!target) throw new Error(`Notification ${notification.id} (${channel}) has no target`);

  if (channel === "whatsapp") {
    const connector = await loadWhatsAppConnector(q, deps.secretKey);
    if (!connector) throw new Error("WhatsApp connector is not configured (setting whatsapp.connector)");
    return async () => {
      const { addressVerified } = await sendWhatsApp(
        connector,
        { to: target, text: notification.body, callId: notification.call_id, idempotencyKey: notification.id },
        deps,
      );
      return addressVerified ? null : UNVERIFIED_ADDRESS;
    };
  }

  // For the `webhook` channel, `target` is the name of a registered webhook. Arbitrary URLs are not
  // accepted.
  const hook = (await loadAllowedWebhooks(q, deps.secretKey)).find((candidate) => candidate.name === target);
  if (!hook) throw new Error(`Webhook ${JSON.stringify(target)} is not registered (setting webhooks.allowed)`);
  return async () => {
    const response = await postToWebhook(hook, { notificationId: notification.id, callId: notification.call_id, body: notification.body }, deps);
    if (!response.ok) throw new Error(`Webhook ${hook.name} answered HTTP ${response.status}`);
    return null;
  };
}

const routine: Routine = {
  kind: "deliver_notification",
  async run(task, deps) {
    const { notificationId } = payloadSchema.parse(task.payload);
    const notification = await withOrg(deps.db, task.organizationId, (q) =>
      q.one<NotificationRow>("select id, channel, target, body, call_id, status, audience from notifications where id = $1", [notificationId]),
    );
    if (!notification) throw new Error(`Notification ${notificationId} not found`);
    // Sends a message to the caller after a dropped call (2026-11-16-follow-up-da-ligacao-que-caiu,
    // section 3.5). The original call timeline gets the result. If the last queue attempt fails,
    // create the fallback follow-up. Earlier failures are retried.
    const callerCall = notification.audience === "caller" ? notification.call_id : null;
    const mark = (status: "sent" | "failed", error: string | null): Promise<void> =>
      withOrg(deps.db, task.organizationId, async (q) => {
        await q.exec("update notifications set status = $2, error = $3 where id = $1", [notificationId, status, error]);
        if (callerCall === null) return;
        if (status === "sent") await recordCallerMessageResult(q, callerCall, "whatsapp_sent", deps.clock.now());
        else if (task.attempts >= MAX_TASK_ATTEMPTS) await recordCallerMessageResult(q, callerCall, "whatsapp_failed", deps.clock.now());
      });
    // Retrying a task after its message was sent must not send it again.
    if (notification.status === "sent") return;

    // Check the do-not-call list again at delivery (independent review of 0.50.0). Review checks at
    // enqueue time, but the caller can join the list before delivery or between attempts. For a
    // listed number, mark the message `failed` without retrying or creating a follow-up because the
    // person asked not to be contacted. Include the outcome and message in the original call
    // timeline.
    if (notification.audience === "caller" && notification.target !== null) {
      const target = notification.target;
      const blocked = await withOrg(deps.db, task.organizationId, async (q) => {
        const e164 = toE164(target) ?? target;
        if (!(await q.one("select 1 from do_not_call where organization_id = $1 and e164 = $2", [q.organizationId, e164]))) return false;
        await q.exec("update notifications set status = 'failed', error = $2 where id = $1", [notificationId, ON_DO_NOT_CALL]);
        if (callerCall !== null) await recordCallerMessageResult(q, callerCall, "whatsapp_do_not_call", deps.clock.now());
        return true;
      });
      if (blocked) return;
    }

    let note: string | null;
    try {
      const send = await withOrg(deps.db, task.organizationId, (q) => prepare(q, notification, deps));
      note = await send();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (notification.audience !== "caller") {
        await mark("failed", message);
        throw error;
      }
      // Omit `cause` . The runner stores only the error message, but logs can read the cause, which
      // carries the number.
      const hidden = withoutCallerNumber(message, notification.target);
      await mark("failed", hidden);
      throw new Error(hidden);
    }
    await mark("sent", note);
  },
};

export default routine;
