import { TEAM_ROLES, canManageRole, type OrgQuery } from "@deskvoice/core";
import { ApiError, notFound, type Role, type Session } from "./context";

export interface TeamMember {
  id: string;
  role: Role;
  disabled: boolean;
}

/**
 * Lock the team member for updates. RLS hides other organizations, so return 404 for their members. The
 * installation support membership (`kind = 'support'`) is outside the team and owners count and also returns
 * 404.
 *
 * Lock active owners in the same query and order every time. The last-owner rule relies on these rows.
 * Locking "a pessoa, depois os donos" made two owners deactivating each other wait until the database
 * aborted one.
 */
export async function loadMember(q: OrgQuery, id: string | undefined): Promise<TeamMember> {
  const locked = await q.many<TeamMember>(
    `select id, role, disabled_at is not null as disabled from users
      where kind = 'member' and (id = $1 or (role = 'owner' and disabled_at is null)) order by id for update`,
    [id],
  );
  const member = locked.find((row) => row.id === id);
  if (!member) throw notFound();
  return member;
}

/**
 * The requester must be able to manage every role involved: the person's current and new roles and the
 * existing and new invitations' roles. Core defines the rule through `canManageRole`. This code turns a
 * refusal into an error. Only an owner can manage or create owners.
 */
export function requireOwnerToManage(session: Session, ...roles: Array<Role | undefined>): void {
  if (roles.some((role) => role !== undefined && !canManageRole(session.role, role))) {
    throw new ApiError(403, "cannot_manage_owner", "Only an owner can invite, change, disable or remove an owner.");
  }
}

/**
 * Always keep one active owner. Call before any change that removes `member`'s active owner status,
 * including self-demotion, deactivation, or removal. `loadMember` has already locked active owners. If two
 * owners demote each other at the same time, only the first succeeds and the second gets `last_owner`.
 */
export async function requireAnotherOwner(q: OrgQuery, member: TeamMember): Promise<void> {
  if (member.role !== "owner" || member.disabled) return;
  const owners = await q.many<{ id: string }>("select id from users where kind = 'member' and role = 'owner' and disabled_at is null");
  if (!owners.some((owner) => owner.id !== member.id)) {
    throw new ApiError(409, "last_owner", "This is the only active owner. Make another person an owner first.");
  }
}

/**
 * Revoke pending invitations the person created and can no longer issue. Call in the transaction that
 * deactivates, removes, or changes the person's role so old permissions cannot survive in a pending
 * invitation. Reactivation or repromotion does not restore them.
 *
 * With no `roleNow` (deactivated or removed), revoke all. With `roleNow`, revoke invitations for roles the
 * new role cannot manage using the same `canManageRole`. Demotion to admin revokes owner invitations,
 * demotion to operator revokes all, and promotion revokes none.
 */
export async function revokeInvitesCreatedBy(q: OrgQuery, userId: string, now: Date, roleNow?: Role): Promise<void> {
  const lost = TEAM_ROLES.filter((role) => roleNow === undefined || !canManageRole(roleNow, role));
  await q.exec("update invites set revoked_at = $2 where created_by = $1 and accepted_at is null and revoked_at is null and role = any($3)", [userId, now, lost]);
}
