import { deleteAccountIfOrphan, endSupportAccessesIfNotAllowed, returnFollowUpsToTeam, type OrgQuery } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, handle } from "../../../../../../server/context";
import { roleName } from "../../../../../../server/shapes";
import { loadMember, requireAnotherOwner, requireOwnerToManage, revokeInvitesCreatedBy } from "../../../../../../server/team";

const PERSON = `id, name, email::text as email, role, disabled_at is null as active`;

// A new role or status can revoke the account's installation support access by removing its last active
// `member` membership or its admin rights under the founding organization rule. `after` checks through the
// system role across organizations and ends access with `revoked`.
export const PATCH = handle(
  {
    support: false,
    body: z.object({ role: roleName.optional(), disabled: z.boolean().optional() }),
    configure: true,
    after: async (changed: Changed, { deps }) => {
      if (changed.changed) await endSupportAccessesIfNotAllowed(deps.db, changed.accountId, deps.clock.now(), changed.actorAccountId);
      return changed.person;
    },
  },
  async ({ q, session, params, body, deps }): Promise<Changed> => {
    const member = await loadMember(q, params.id);
    requireOwnerToManage(session, member.role, body.role);
    const role = body.role ?? member.role;
    const disabled = body.disabled ?? member.disabled;
    // Reject changes to the requester's own role because someone who demotes themselves could not undo it.
    if (member.id === session.userId && role !== member.role) throw new ApiError(400, "cannot_change_self_role", "You cannot change your own role. Ask another owner.");
    if (role !== "owner" || disabled) await requireAnotherOwner(q, member);

    const person = await q.one<Record<string, unknown> & { accountId: string }>(`update users set role = $2, disabled_at = case when $3 then coalesce(disabled_at, $4) else null end where id = $1 returning ${PERSON}, account_id as "accountId"`, [
      member.id,
      role,
      disabled,
      deps.clock.now(),
    ]);
    // Deactivation immediately signs the person out and invalidates the invitations they created.
    if (disabled) {
      await q.exec("delete from sessions where user_id = $1", [member.id]);
      await revokeInvitesCreatedBy(q, member.id, deps.clock.now());
      // When someone leaves, reassign their open follow-ups to the team. Agents that previously assigned
      // them follow-ups now assign them to the team.
      await returnFollowUpsToTeam(q, member.id, deps.clock.now());
      await q.exec("update agents set follow_up_owner_user_id = null where follow_up_owner_user_id = $1", [member.id]);
    } else if (role !== member.role) {
      // After a role change, invalidate invitations that the person can no longer issue.
      await revokeInvitesCreatedBy(q, member.id, deps.clock.now(), role);
    }
    if (!person) throw new ApiError(404, "not_found", "Not found.");
    const { accountId, ...shown } = person;
    return { person: shown, accountId, actorAccountId: await accountOfUser(q, session.userId), changed: role !== member.role || disabled !== member.disabled };
  },
);

// Permanently remove only members who have never decided an approval or closed a follow-up. History needs
// their identity because deletion would clear the foreign key `closed_by`. Deactivate anyone else. Closed
// follow-ups no longer count once retention deletes them.
export const DELETE = handle(
  {
    support: false,
    configure: true,
    // `deskvoice_app` cannot delete the account. Delete it through the system role only after removing its
    // membership. Otherwise the email is tied to an account without membership and new invitations to it
    // fail with `email_taken`. If account deletion fails, membership removal still applies.
    after: async (removed: Removed, { deps, session }) => {
      // Removing this membership may remove the account's last active `member`. End its support access if
      // so.
      await endSupportAccessesIfNotAllowed(deps.db, removed.accountId, deps.clock.now(), removed.actorAccountId);
      await deleteAccountIfOrphan(deps.db, removed.accountId, deps.clock.now(), { actorAccountId: removed.actorAccountId, organizationId: session.organizationId });
      return null;
    },
  },
  async ({ q, session, params, deps }): Promise<Removed> => {
    const member = await loadMember(q, params.id);
    requireOwnerToManage(session, member.role);
    await requireAnotherOwner(q, member);
    if (await q.one("select 1 from approvals where decided_by = $1 union all select 1 from follow_ups where closed_by = $1 limit 1", [member.id])) {
      throw new ApiError(409, "has_history", "This person decided approvals or closed follow-ups. Disable the account instead of removing it.");
    }
    // Do this before deletion. Removing the member clears invitation `created_by`, which would make the
    // invitations impossible to find afterward.
    await revokeInvitesCreatedBy(q, member.id, deps.clock.now());
    const removed = await q.one<{ accountId: string }>("delete from users where id = $1 returning account_id as \"accountId\"", [member.id]);
    if (!removed) throw new ApiError(404, "not_found", "Not found.");
    return { accountId: removed.accountId, actorAccountId: await accountOfUser(q, session.userId) };
  },
);

async function accountOfUser(q: OrgQuery, userId: string): Promise<string | null> {
  return (await q.one<{ accountId: string }>("select account_id as \"accountId\" from users where id = $1", [userId]))?.accountId ?? null;
}

interface Changed {
  person: Record<string, unknown>;
  accountId: string;
  actorAccountId: string | null;
  changed: boolean;
}

interface Removed {
  accountId: string;
  actorAccountId: string | null;
}
