import { enqueueTask, type Clock, type OrgQuery } from "@deskvoice/core";

/**
 * Creates a dashboard notice and queues delivery in the same form that tools use via `notifyHumans`
 * in @deskvoice/tools. Operators can see a failure that the caller cannot report through the
 * dashboard.
 */
export async function panelNotice(q: OrgQuery, clock: Clock, callId: string | null, body: string): Promise<void> {
  const row = await q.one<{ id: string }>(
    "insert into notifications (organization_id, call_id, channel, target, body, created_at) values ($1, $2, 'panel', null, $3, $4) returning id",
    [q.organizationId, callId, body, clock.now()],
  );
  if (!row) throw new Error("Panel notification was not created");
  await enqueueTask(q, { kind: "deliver_notification", payload: { notificationId: row.id }, callId: callId ?? undefined, runAt: clock.now() });
}
