import { FOLLOW_UP_OVERDUE_AFTER_MS, TRANSCRIPT_RETENTION_SETTING, transcriptRetentionOf } from "@deskvoice/core";
import { ApiError, handle } from "../../../../server/context";
import { followUpsFor } from "../../../../server/follow-ups";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIEWS = ["open", "mine", "overdue", "closed"] as const;
type View = (typeof VIEWS)[number];

// Cada vista: o filtro, a ordem e os parâmetros que ele usa.
const VIEW_QUERY: Record<View, (userId: string, now: Date) => [string, unknown[]]> = {
  open: () => ["f.status = 'open' order by f.due_at", []],
  mine: (userId) => ["f.status = 'open' and f.owner_user_id = $1 order by f.due_at", [userId]],
  // Overdue means still open a day after the due date. The notification routine uses the same rule.
  overdue: (_userId, now) => ["f.status = 'open' and f.due_at <= $1 order by f.due_at", [new Date(now.getTime() - FOLLOW_UP_OVERDUE_AFTER_MS)]],
  closed: () => ["f.status <> 'open' order by f.closed_at desc", []],
};

/**
 * Return the organization's follow-ups in the requested view (open, mine, overdue, or closed), or all
 * follow-ups for one call (`callId`), which lets the timeline look up titles by ID. Include the retention
 * period so the panel can flag open follow-ups older than that period.
 */
export const GET = handle({}, async ({ q, url, session, deps }) => {
  const callId = url.searchParams.get("callId");
  const view = (url.searchParams.get("view") ?? "open") as View;
  if (callId !== null && !UUID.test(callId)) throw new ApiError(400, "validation_error", "callId: must be a call id");
  if (!VIEWS.includes(view)) throw new ApiError(400, "validation_error", `view: unknown view "${view}"`);
  const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [TRANSCRIPT_RETENTION_SETTING]);
  const retentionDays = transcriptRetentionOf(stored?.value);
  if (callId === null) {
    const [where, params] = VIEW_QUERY[view](session.userId, deps.clock.now());
    return { items: await followUpsFor(q, session, `${where} limit 200`, params), retentionDays };
  }
  // For the call timeline, return the call's follow-ups and the names of people referenced in events,
  // including prior owners, closers, and deactivated users.
  return {
    items: await followUpsFor(q, session, "f.call_id = $1 order by f.created_at, f.id", [callId]),
    retentionDays,
    people: await q.many(
      `select id, name from users where id in (
         select (payload ->> key)::uuid from call_events, unnest(array['ownerUserId', 'closedBy']) as key
          where call_id = $1 and kind in ('follow_up_created', 'follow_up_assigned', 'follow_up_closed') and payload ->> key is not null)`,
      [callId],
    ),
  };
});
