import { addMembership, administersInstallationSql, createMember, deleteOrphanAccount } from "./accounts";
import { hashToken } from "./password";
import type { Db } from "./types";
import { withSystem } from "./with-org";

export const TEAM_ROLES = ["owner", "admin", "operator"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

/**
 * Single rule for who can manage whom on the team. Owners manage everyone. Admins manage admins and
 * operators. Operators manage nobody. Managing includes inviting, editing, deactivating, and
 * removing, and determines whether an existing invitation remains valid.
 */
export function canManageRole(actor: TeamRole, target: TeamRole): boolean {
  return actor === "owner" || (actor === "admin" && target !== "owner");
}

export interface InviteSummary {
  organizationId: string;
  organizationName: string;
  email: string;
  name: string;
  role: TeamRole;
  /**
   * Whether the invited email already has an account and the page asks for its existing password.
   * Only reveal this for a valid invitation. An orphaned account with no links, left behind by a
   * removal that could not clean it up, counts as no account.
   */
  existingAccount: boolean;
}

/**
 * Accept with a new account and its hashed password, or with the existing account for that email.
 * `verify` checks the existing password without exposing its hash outside this package.
 */
export type AcceptInviteInput =
  | { account: "new"; name: string; passwordHash: string }
  | { account: "existing"; name: string; password: string; verify: (password: string, stored: string) => Promise<boolean> };

/**
 * `invalid`: invalid token. `existing_account`: the email gained an account and the person must use
 * its password. `no_account`: the account is gone or has no links and the person must set a new
 * password. `invalid_credentials`: the password does not match. `already_member`: the account has
 * an active or inactive link to this organization. None of these consumes the invitation.
 */
export type AcceptInviteResult =
  | { ok: true; userId: string; organizationId: string; accountId: string }
  | { ok: false; reason: "invalid" | "existing_account" | "no_account" | "invalid_credentials" | "already_member" };

// Someone accepting an invite has no session. The token determines the organization, so these two
// functions span organizations under the system role and stay here with tests. Look up only the
// token hash. The cleartext token exists only in the link.
//
// An invite is valid while its creator is active under `kind = 'member'`. Otherwise someone could
// invite themselves and use the link after deactivation. The panel revokes invites on deactivation
// or removal, and this condition still applies if a future path omits revocation. Removing a
// creator sets `created_by` to null, which also invalidates the invite.
//
// An invitation remains valid only while the creator's current role can manage the invited role. A
// demoted owner who invited another owner cannot leave a valid link they could no longer issue. The
// expression below implements `canManageRole` in SQL. A test compares all nine role pairs to keep
// them in sync.
//
// An exception covers the first owner invitation issued by installation administration (R8 design,
// section 3.3). The issuer has no link to this organization, so store its account
// (`created_by_account`). The invite is valid while the organization has no `member` link and the
// account still administers the installation under `isInstallationAdmin`. The first accepted
// installation invite closes this path. Removing the account from the list or deleting it (the
// column becomes null) invalidates the link. A dedicated column marks this path. Null `created_by`
// still means the creator left the team. The two paths are exclusive: team invitations lack the
// mark and the database refuses the mark alongside a team creator.
const CREATOR_STILL_MANAGES = `((not i.installation_invite and exists (select from users c
   where c.organization_id = i.organization_id and c.id = i.created_by and c.kind = 'member' and c.disabled_at is null
     and (c.role = 'owner' or (c.role = 'admin' and i.role <> 'owner'))))
   or (i.installation_invite and i.role = 'owner' and i.created_by is null and i.created_by_account is not null
       and ${administersInstallationSql("i.created_by_account")}
       and not exists (select from users m where m.organization_id = i.organization_id and m.kind = 'member')))`;

/**
 * Invitation opened by this token, or `null`. A missing, expired, accepted, or revoked invitation,
 * or one whose creator left the team, returns the same result so token guesses reveal nothing.
 */
export function findInviteByToken(db: Db, token: string, now: Date): Promise<InviteSummary | null> {
  return withSystem(db, (q) =>
    q.one<InviteSummary>(
      `select i.organization_id as "organizationId", o.name as "organizationName", i.email::text as email, i.name, i.role,
              exists (select from accounts a where a.email = i.email and ${HAS_LINK("a.id")}) as "existingAccount"
         from invites i join organizations o on o.id = i.organization_id
        where i.token_hash = $1 and i.accepted_at is null and i.revoked_at is null and i.expires_at > $2 and ${CREATOR_STILL_MANAGES}`,
      [hashToken(token), now],
    ),
  );
}

/**
 * Whether the account has any link of any `kind`. A linkless account is orphaned and counts as
 * absent.
 */
const HAS_LINK = (account: string): string => `exists (select from users u where u.account_id = ${account})`;

const PENDING = `token_hash = $1 and accepted_at is null and revoked_at is null and expires_at > $2 and ${CREATOR_STILL_MANAGES}`;

/**
 * Rolls back acceptance and removes the accepted marker, leaving the invite valid. Reports the
 * reason.
 */
class Refused extends Error {
  constructor(readonly reason: Exclude<AcceptInviteResult, { ok: true }>["reason"]) {
    super(reason);
  }
}

/**
 * Accepts the invitation and consumes its token in one transaction. If two accept the same token
 * concurrently, conditional acceptance lets only one find a pending invite.
 * - **New account**: if there is no account or an orphan only, create an account and a `member`
 *   link. `deleteAccountIfOrphan` clears an orphan before creation, and audits any removal of its
 *   installation administrator flag as `orphan_on_invite`. Nothing carries over. If the email
 *   gained a linked account since the page loaded, write nothing and return `existing_account`.
 * - **Existing account**: verify its deliberately slow password outside the transaction. Inside,
 *   check that it is the same account with the same password and at least one link. Add only the
 *   `member` link and keep the password. An existing link in this organization returns
 *   `already_member`. The caller enforces the same attempt limit as login. In either case
 *   `last_organization_id` becomes the invited organization so the new session and next login start
 *   there.
 */
export async function acceptInvite(db: Db, token: string, input: AcceptInviteInput, now: Date): Promise<AcceptInviteResult> {
  let verified: { accountId: string; passwordHash: string } | null = null;
  if (input.account === "existing") {
    const found = await withSystem(db, (q) =>
      q.one<{ accountId: string | null; passwordHash: string | null }>(
        `select a.id as "accountId", a.password_hash as "passwordHash"
           from invites i left join accounts a on a.email = i.email and ${HAS_LINK("a.id")}
          where ${PENDING}`,
        [hashToken(token), now],
      ),
    );
    if (!found) return { ok: false, reason: "invalid" };
    if (!found.accountId || !found.passwordHash) return { ok: false, reason: "no_account" };
    if (!(await input.verify(input.password, found.passwordHash))) return { ok: false, reason: "invalid_credentials" };
    verified = { accountId: found.accountId, passwordHash: found.passwordHash };
  }

  try {
    return await withSystem(db, async (q) => {
      const invite = await q.one<{ id: string; organizationId: string; email: string; role: TeamRole }>(
        `update invites i set accepted_at = $2 where ${PENDING} returning id, organization_id as "organizationId", email::text as email, role`,
        [hashToken(token), now],
      );
      if (!invite) return { ok: false, reason: "invalid" };

      // Locks the email's account through the transaction. A new link requires `key share` on this
      // row and waits, so the check below stays current through commit.
      const account = await q.one<{ id: string; passwordHash: string; linked: boolean }>(
        `select a.id, a.password_hash as "passwordHash", ${HAS_LINK("a.id")} as linked from accounts a where a.email = $1 for update`,
        [invite.email],
      );

      let accountId: string;
      let userId: string;
      if (verified) {
        if (!account?.linked) throw new Refused("no_account");
        // If this is another account with the same email, or the password changed after
        // verification, the earlier password check no longer applies.
        if (account.id !== verified.accountId || account.passwordHash !== verified.passwordHash) throw new Refused("invalid_credentials");
        if (await q.one("select 1 from users where organization_id = $1 and account_id = $2", [invite.organizationId, account.id])) throw new Refused("already_member");
        accountId = account.id;
        userId = await addMembership(q, { organizationId: invite.organizationId, accountId, name: input.name, role: invite.role });
      } else {
        if (input.account !== "new") throw new Error("acceptInvite: unreachable");
        if (account?.linked) throw new Refused("existing_account");
        if (account) await deleteOrphanAccount(q, account.id, now, { organizationId: invite.organizationId, source: "orphan_on_invite" });
        const member = await createMember(q, { organizationId: invite.organizationId, email: invite.email, name: input.name, passwordHash: input.passwordHash, role: invite.role });
        // Another concurrent acceptance created a linked account for this email.
        if (!member) throw new Refused("existing_account");
        ({ accountId, userId } = member);
      }
      await q.exec("update accounts set last_organization_id = $2 where id = $1", [accountId, invite.organizationId]);
      await q.exec("update invites set accepted_user_id = $2 where id = $1", [invite.id, userId]);
      return { ok: true, userId, organizationId: invite.organizationId, accountId };
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  }
}
