import { FOLLOW_UP_OVERDUE_AFTER_MS, type OrgQuery } from "@deskvoice/core";
import { ApiError, CONFIG_ROLES, notFound, type Session } from "./context";

/** Follow-up columns for the panel, including the names of the owner and the person who closed it. */
const FOLLOW_UP_SELECT = `
  select f.id, f.call_id as "callId", f.caller_e164 as "caller", f.title, f.details, f.owner_user_id as "ownerUserId",
         o.name as "ownerName", f.due_at as "dueAt", f.status, f.closed_at as "closedAt", f.closed_by as "closedBy",
         c.name as "closedByName", f.closing_note as "closingNote", f.created_at as "createdAt"
    from follow_ups f left join users o on o.id = f.owner_user_id left join users c on c.id = f.closed_by`;

/**
 * Check follow-up permissions. Operators can modify their own and the team's follow-ups. Owners and admins
 * can modify any. Requests for another organization's follow-up see no record.
 */
export const canChangeFollowUp = (session: Session, ownerUserId: string | null): boolean =>
  CONFIG_ROLES.includes(session.role) || ownerUserId === null || ownerUserId === session.userId;

export async function requireFollowUpAccess(q: OrgQuery, id: string, session: Session): Promise<void> {
  // `for update` locks the row until the route writes in the same transaction. Without the lock under read
  // committed, an operator could close a follow-up that an admin just reassigned. The check would read its
  // old owner and the `update` would wait and overwrite the change.
  const row = await q.one<{ owner: string | null }>("select owner_user_id as owner from follow_ups where id = $1 for update", [id]);
  if (!row) throw notFound();
  if (!canChangeFollowUp(session, row.owner)) throw new ApiError(403, "forbidden", "This follow-up belongs to another person. Ask an owner or admin.");
}

/**
 * The panel's follow-up includes `canChange` so it can hide actions API would reject. `overdueAt` is when it
 * becomes overdue, using the notification routine's rule.
 */
export async function followUpsFor(q: OrgQuery, session: Session, where: string, params: unknown[]): Promise<Array<Record<string, unknown>>> {
  const rows = await q.many<{ ownerUserId: string | null; dueAt: Date }>(`${FOLLOW_UP_SELECT} where ${where}`, params);
  return rows.map((row) => ({ ...row, overdueAt: new Date(row.dueAt.getTime() + FOLLOW_UP_OVERDUE_AFTER_MS), canChange: canChangeFollowUp(session, row.ownerUserId) }));
}
