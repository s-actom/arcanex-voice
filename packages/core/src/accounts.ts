import { ADMINS_EXPLICIT_KEY, FOUNDING_ORGANIZATION_KEY, recordInstallationEvent } from "./installation";
import type { TeamRole } from "./invites";
import type { Db, OrgQuery } from "./types";
import { endSupportAccessesIfNotAllowedIn } from "./support-access";
import { withSystem } from "./with-org";

/**
 * Accounts (section 3.1 of the R8 design). An account stores the email, password hash, and
 * installation administrator flag. A row in `users` links that account to an organization and gives
 * it a role there. `accounts` has no `organization_id`, and `deskvoice_app` has no privileges on
 * it. Only the system role can read it, through this file. A route scoped to an organization cannot
 * access password hashes across accounts. Login, password checks, and installation roles require
 * `kind = 'member'`. A `support` link (the "sign in as" feature from slice 5) cannot sign in, check
 * a password, or grant an installation role. `deleteAccountIfOrphan` counts every link when
 * deciding whether to keep the account.
 */

export interface LoginAccount {
  accountId: string;
  passwordHash: string;
  /** Active link used to sign in, or `null` if there is none (the account is deactivated). */
  member: { id: string; organizationId: string; name: string; role: TeamRole } | null;
}

/**
 * Looks up an account by email and selects the link used to sign in. Use the last organization if
 * its link is still active, otherwise use the oldest. The lookup spans organizations because the
 * email determines the organization.
 */
export async function findLoginAccount(db: Db, email: string): Promise<LoginAccount | null> {
  const row = await withSystem(db, (q) =>
    q.one<{ accountId: string; passwordHash: string; userId: string | null; organizationId: string | null; name: string | null; role: TeamRole | null }>(
      `select a.id as "accountId", a.password_hash as "passwordHash", m.id as "userId", m.organization_id as "organizationId", m.name, m.role
         from accounts a
         left join lateral (
           select u.id, u.organization_id, u.name, u.role
             from users u
            where u.account_id = a.id and u.kind = 'member' and u.disabled_at is null
            order by (u.organization_id = a.last_organization_id) desc nulls last, u.created_at, u.id
            limit 1
         ) m on true
        where a.email = $1`,
      [email],
    ),
  );
  if (!row) return null;
  const member = row.userId && row.organizationId && row.name !== null && row.role ? { id: row.userId, organizationId: row.organizationId, name: row.name, role: row.role } : null;
  return { accountId: row.accountId, passwordHash: row.passwordHash, member };
}

/**
 * Checks whether an account already exists for the email, so callers can reject before computing
 * the deliberately expensive hash.
 */
export async function accountExists(db: Db, email: string): Promise<boolean> {
  return withSystem(db, async (q) => (await q.one("select 1 from accounts where email = $1", [email])) !== null);
}

/**
 * Creates the account. Returns `null` if one already exists for the email. `q` must come from
 * `withSystem`.
 */
export async function createAccount(q: OrgQuery, account: { email: string; passwordHash: string }): Promise<string | null> {
  const row = await q.one<{ id: string }>("insert into accounts (email, password_hash) values ($1, $2) on conflict (email) do nothing returning id", [
    account.email,
    account.passwordHash,
  ]);
  return row?.id ?? null;
}

/**
 * Creates the account and its `member` link to the organization in the caller's transaction. If an
 * account already exists for the email, returns `null` without writing. `q` must come from
 * `withSystem`.
 */
export async function createMember(
  q: OrgQuery,
  member: { organizationId: string; email: string; name: string; passwordHash: string; role: TeamRole },
): Promise<{ accountId: string; userId: string } | null> {
  const accountId = await createAccount(q, member);
  if (!accountId) return null;
  const userId = await addMembership(q, { organizationId: member.organizationId, accountId, name: member.name, role: member.role });
  return { accountId, userId };
}

/**
 * Creates a `member` link from an existing account to an organization in the caller's transaction.
 * This is the only function that writes `users.email`. It copies the email from the account so the
 * two cannot diverge. The database refuses a second link to the same organization
 * (`users_one_membership_idx`), and the caller checks first. `q` must come from `withSystem`.
 */
export async function addMembership(q: OrgQuery, member: { organizationId: string; accountId: string; name: string; role: TeamRole }): Promise<string> {
  const user = await q.one<{ id: string }>(
    "insert into users (organization_id, account_id, kind, email, name, role) select $1, a.id, 'member', a.email, $3, $4 from accounts a where a.id = $2 returning id",
    [member.organizationId, member.accountId, member.name, member.role],
  );
  if (!user) throw new Error("addMembership: the account does not exist");
  return user.id;
}

/** The account for a `member` link, or `null`. */
export function accountOfMember(db: Db, userId: string): Promise<string | null> {
  return withSystem(db, async (q) => (await q.one<{ id: string }>("select account_id as id from users where id = $1 and kind = 'member'", [userId]))?.id ?? null);
}

/**
 * Checks the password for the account linked through a `member` row without exposing the hash.
 * Returns `null` if the link does not exist. The caller supplies `verify`; the panel injects its
 * own so tests can count checks.
 */
export async function checkMemberPassword(db: Db, userId: string, password: string, verify: (password: string, stored: string) => Promise<boolean>): Promise<boolean | null> {
  const row = await withSystem(db, (q) =>
    q.one<{ passwordHash: string }>(
      `select a.password_hash as "passwordHash" from users u join accounts a on a.id = u.account_id where u.id = $1 and u.kind = 'member'`,
      [userId],
    ),
  );
  if (!row) return null;
  return verify(password, row.passwordHash);
}

/**
 * Changes the password for the account linked through a `member` row and ends its other sessions.
 * The session that made the change keeps `keepSessionId`. Returns the number of sessions ended, or
 * `null` if the link does not exist.
 */
export function changeMemberPassword(db: Db, userId: string, passwordHash: string, keepSessionId: string): Promise<number | null> {
  return withSystem(db, async (q) => {
    const account = await q.one<{ id: string }>("update accounts a set password_hash = $2 from users u where u.id = $1 and u.kind = 'member' and a.id = u.account_id returning a.id", [
      userId,
      passwordHash,
    ]);
    if (!account) return null;
    return closeSessions(q, account.id, keepSessionId);
  });
}

/**
 * Changes the password for the account with the given email address and ends all its sessions. Only
 * for `reset-password`, which runs inside the VPS. Returns the number of sessions ended, or `null`
 * if no account has that email address.
 */
export function resetAccountPassword(db: Db, email: string, passwordHash: string): Promise<number | null> {
  return withSystem(db, async (q) => {
    const account = await q.one<{ id: string }>("update accounts set password_hash = $2 where email = $1 returning id", [email, passwordHash]);
    if (!account) return null;
    return closeSessions(q, account.id, null);
  });
}

function closeSessions(q: OrgQuery, accountId: string, keepSessionId: string | null): Promise<number> {
  // End sessions by membership link so every session belonging to the account is covered regardless
  // of `sessions.account_id`.
  return q.exec("delete from sessions s using users u where u.id = s.user_id and u.account_id = $1 and s.id is distinct from $2", [accountId, keepSessionId]);
}

/**
 * Deletes an account with no remaining links of any `kind`. This follows member removal so the
 * email and hash do not linger in an account that can no longer sign in. Accounts with another link
 * remain. If the account held the installation administrator flag, record its loss in the audit
 * log. Returns whether it deleted the account.
 */
export function deleteAccountIfOrphan(db: Db, accountId: string, now: Date, detail: { actorAccountId?: string | null; organizationId?: string | null } = {}): Promise<boolean> {
  return withSystem(db, (q) => deleteOrphanAccount(q, accountId, now, { ...detail, source: "member_removed" }));
}

/**
 * Why the orphaned account was removed, recorded in `installation_admin_revoked` if it held the
 * flag.
 */
export type OrphanSource = "member_removed" | "orphan_on_invite";

/**
 * `deleteAccountIfOrphan` inside the caller's transaction. An account can become orphaned when a
 * member is removed and the cleanup after commit fails. A new invitation to the same email deletes
 * any leftover account before creating the new one. The installation administrator flag is removed
 * with the old account and never carries over. `q` must come from `withSystem`.
 */
export async function deleteOrphanAccount(
  q: OrgQuery,
  accountId: string,
  now: Date,
  detail: { actorAccountId?: string | null; organizationId?: string | null; source: OrphanSource },
): Promise<boolean> {
  const gone = await q.one<{ admin: boolean }>(
    `delete from accounts a where a.id = $1 and not exists (select from users u where u.account_id = a.id)
     returning a.installation_admin_at is not null as admin`,
    [accountId],
  );
  if (!gone) return false;
  if (gone.admin) {
    await recordInstallationEvent(q, now, "installation_admin_revoked", {
      actorAccountId: detail.actorAccountId,
      organizationId: detail.organizationId,
      payload: { account_id: accountId, source: detail.source },
    });
  }
  return true;
}

/** An organization where the account has an active `member` link, as listed in the header switcher. */
export interface Membership {
  organizationId: string;
  organizationName: string;
}

/**
 * Organizations where the account has an active `member` link, by name. `support` links (the "sign
 * in as" feature from slice 5) and deactivated links are excluded. The query spans organizations
 * because the account itself has no organization.
 */
export function listMemberships(db: Db, accountId: string): Promise<Membership[]> {
  return withSystem(db, (q) =>
    q.many<Membership>(
      `select o.id as "organizationId", o.name as "organizationName"
         from users u join organizations o on o.id = u.organization_id
        where u.account_id = $1 and u.kind = 'member' and u.disabled_at is null
        order by o.name, o.id`,
      [accountId],
    ),
  );
}

/**
 * Moves a session to another organization for the same account (section 3.1). Requires an active
 * `member` link to the destination and changes `organization_id` and `user_id` in the same
 * `sessions` row. The cookie stays the same. Saves `last_organization_id` for the next sign-in.
 * Returns `false` without changes if the organization does not exist, the account lacks an active
 * `member` link to it, or the session belongs to another account. The caller sees the same "not
 * found" for all four cases.
 */
export function switchOrganization(db: Db, sessionId: string, accountId: string, organizationId: string): Promise<boolean> {
  return withSystem(db, async (q) => {
    const target = await q.one<{ id: string }>(
      "select id from users where account_id = $1 and organization_id = $2 and kind = 'member' and disabled_at is null",
      [accountId, organizationId],
    );
    if (!target) return false;
    // The current membership link must associate the session with the account, as `findSession`
    // checks.
    const moved = await q.exec(
      `update sessions s set organization_id = $3, user_id = $4, account_id = $2
        where s.id = $1 and exists (select from users cur where cur.id = s.user_id and cur.organization_id = s.organization_id and cur.account_id = $2)`,
      [sessionId, accountId, organizationId, target.id],
    );
    if (moved !== 1) return false;
    await q.exec("update accounts set last_organization_id = $2 where id = $1", [accountId, organizationId]);
    return true;
  });
}

/**
 * The single check for who administers the installation (section 3.2). Reads stored state so
 * changes in organization count cannot transfer the role. 1. An account with
 * `installation_admin_at` is an installation administrator. 2. Until
 * `installation.admins_explicit_at` exists, active `member` links with `owner` or `admin` in the
 * founding organization also confer the role. These are the people who could already run updates,
 * so single-customer installations see no change. An organization inserted with direct SQL cannot
 * be the founder or confer this role.
 */
export function isInstallationAdmin(db: Db, accountId: string): Promise<boolean> {
  return withSystem(db, async (q) => {
    const row = await q.one<{ administers: boolean }>(`select ${administersInstallationSql("$1")} as administers`, [accountId]);
    return row?.administers === true;
  });
}

/**
 * The `isInstallationAdmin` rule in SQL for use within another query, such as the first owner's
 * invite in `invites.ts`. Both use one source so they cannot diverge. `account` is a SQL expression
 * from code, such as a parameter or column. External text never goes in it. Run under the system
 * role.
 */
/**
 * The account's open support accesses on `support` links, locked for closing by
 * `endSupportAccessesIfNotAllowedIn` in `support-access.ts`. Uses the caller's transaction under
 * the system role.
 */
export async function openSupportAccessesOf(q: OrgQuery, accountId: string): Promise<string[]> {
  const rows = await q.many<{ id: string }>(
    `select sa.id from support_accesses sa join users u on u.id = sa.user_id and u.organization_id = sa.organization_id
      where u.account_id = $1 and u.kind = 'support' and sa.ended_at is null
      order by sa.id
      for update of sa`,
    [accountId],
  );
  return rows.map((row) => row.id);
}

export function administersInstallationSql(account: string): string {
  return `(exists (select from accounts a where a.id = ${account} and a.installation_admin_at is not null)
     or (not exists (select from installation_settings where key = ${sqlLiteral(ADMINS_EXPLICIT_KEY)})
         and exists (select from users u
                       join installation_settings s on s.key = ${sqlLiteral(FOUNDING_ORGANIZATION_KEY)} and u.organization_id = (s.value #>> '{}')::uuid
                      where u.account_id = ${account} and u.kind = 'member' and u.disabled_at is null and u.role in ('owner', 'admin'))))`;
}

function sqlLiteral(value: string): string {
  if (!/^[a-z_.]+$/.test(value)) throw new Error(`sqlLiteral: unexpected key ${JSON.stringify(value)}`);
  return `'${value}'`;
}

export type GrantInstallationAdminResult = { granted: true; accountId: string } | { granted: false; reason: "email_not_found" | "already_granted" };

/**
 * Grants installation administrator status to the account with the given email. This is the
 * emergency fallback (`install/grant-installation-admin.sh`) and runs inside the VPS, where anyone
 * with server access already owns the installation. Records `installation_admin_granted` in the
 * installation audit log.
 */
export function grantInstallationAdmin(db: Db, email: string, now: Date): Promise<GrantInstallationAdminResult> {
  return withSystem(db, async (q) => {
    const account = await q.one<{ id: string; already: boolean }>("select id, installation_admin_at is not null as already from accounts where email = $1 for update", [email]);
    if (!account) return { granted: false, reason: "email_not_found" };
    if (account.already) return { granted: false, reason: "already_granted" };
    await q.exec("update accounts set installation_admin_at = $2 where id = $1", [account.id, now]);
    await recordInstallationEvent(q, now, "installation_admin_granted", { payload: { account_id: account.id, source: "command" } });
    return { granted: true, accountId: account.id };
  });
}

/**
 * Lock for the list of installation administrators. Grants, revocations, and creation of the second
 * organization acquire it inside the caller's transaction. Two administrators revoking one another
 * concurrently cannot empty the list. `q` must come from `withSystem`.
 */
export async function lockInstallationAdmins(q: OrgQuery): Promise<void> {
  await q.exec("select pg_advisory_xact_lock(hashtext('deskvoice.installation_admins'))");
}

/** A person as displayed in the installation area: the account and the name from its oldest link. */
export interface InstallationPerson {
  accountId: string;
  email: string;
  name: string;
}

/**
 * How the list will change when it becomes explicit (section 3.2, item 3), based on the founding
 * organization. `granted` lists the active owners who will receive the flag. `losing` lists the
 * active admins without the flag who will lose the installation role. Once the list is explicit,
 * both lists are empty because another organization's creation does not change anyone's role. `q`
 * must come from `withSystem`.
 */
export async function explicitAdminsTransition(q: OrgQuery): Promise<{ explicit: boolean; granted: InstallationPerson[]; losing: InstallationPerson[] }> {
  const explicit = (await q.one("select 1 from installation_settings where key = $1", [ADMINS_EXPLICIT_KEY])) !== null;
  if (explicit) return { explicit, granted: [], losing: [] };
  const rows = await q.many<InstallationPerson & { role: TeamRole }>(
    `select a.id as "accountId", a.email::text as email, u.name, u.role
       from users u
       join installation_settings s on s.key = $1 and u.organization_id = (s.value #>> '{}')::uuid
       join accounts a on a.id = u.account_id
      where u.kind = 'member' and u.disabled_at is null and u.role in ('owner', 'admin') and a.installation_admin_at is null
      order by u.name, a.email`,
    [FOUNDING_ORGANIZATION_KEY],
  );
  const person = ({ accountId, email, name }: InstallationPerson): InstallationPerson => ({ accountId, email, name });
  return { explicit, granted: rows.filter((row) => row.role === "owner").map(person), losing: rows.filter((row) => row.role === "admin").map(person) };
}

/**
 * Grants the flag to an account and records `installation_admin_granted`. Returns whether it
 * granted the flag and leaves an account that already has it unchanged. `q` must come from
 * `withSystem` with the list lock held.
 */
export async function markInstallationAdmin(q: OrgQuery, accountId: string, now: Date, detail: { actorAccountId: string | null; source: string }): Promise<boolean> {
  const marked = await q.exec("update accounts set installation_admin_at = $2 where id = $1 and installation_admin_at is null", [accountId, now]);
  if (marked === 0) return false;
  await recordInstallationEvent(q, now, "installation_admin_granted", { actorAccountId: detail.actorAccountId, payload: { account_id: accountId, source: detail.source } });
  return true;
}

export interface InstallationAdmin extends InstallationPerson {
  /**
   * When the account received the flag, or `null` if it qualifies only under the founding
   * organization's rule while the list is implicit.
   */
  since: string | null;
}

/**
 * Lists installation administrators under the same rule as `isInstallationAdmin`: accounts with the
 * flag and, while the list is implicit, active owners and admins in the founding organization.
 */
export function listInstallationAdmins(db: Db): Promise<{ explicit: boolean; admins: InstallationAdmin[] }> {
  return withSystem(db, async (q) => {
    const explicit = (await q.one("select 1 from installation_settings where key = $1", [ADMINS_EXPLICIT_KEY])) !== null;
    const admins = await q.many<InstallationAdmin>(
      `select a.id as "accountId", a.email::text as email,
              coalesce((select u.name from users u where u.account_id = a.id and u.kind = 'member' order by u.created_at, u.id limit 1), '') as name,
              a.installation_admin_at as since
         from accounts a
        where a.installation_admin_at is not null
           or (not $2::boolean and exists (select from users u
                                    join installation_settings s on s.key = $1 and u.organization_id = (s.value #>> '{}')::uuid
                                   where u.account_id = a.id and u.kind = 'member' and u.disabled_at is null and u.role in ('owner', 'admin')))
        order by name, a.email`,
      [FOUNDING_ORGANIZATION_KEY, explicit],
    );
    return { explicit, admins: admins.map((admin) => ({ ...admin, since: admin.since === null ? null : new Date(admin.since).toISOString() })) };
  });
}

export type GrantByAdminResult = { ok: true; accountId: string } | { ok: false; reason: "email_not_found" | "already_granted" };

/**
 * An installation administrator adds another account to the list by email (section 3.2, list
 * rules).
 */
export function grantInstallationAdminBy(db: Db, actorAccountId: string, email: string, now: Date): Promise<GrantByAdminResult> {
  return withSystem(db, async (q) => {
    await lockInstallationAdmins(q);
    const account = await q.one<{ id: string }>("select id from accounts where email = $1", [email]);
    if (!account) return { ok: false, reason: "email_not_found" };
    if (!(await markInstallationAdmin(q, account.id, now, { actorAccountId, source: "panel" }))) return { ok: false, reason: "already_granted" };
    return { ok: true, accountId: account.id };
  });
}

export type RevokeResult = { ok: true } | { ok: false; reason: "not_found" | "last_admin" };

/**
 * Removes an account's flag. Returns `last_admin` if no administrator would remain. Once explicit,
 * the list cannot be empty. While implicit, an account that is also an owner or admin in the
 * founding organization retains the role under the founding organization's rule. Count only people
 * who can sign in to the panel. A flag without an active `member` link, as required by
 * `findLoginAccount`, cannot administer through the panel and does not prevent refusal.
 */
export function revokeInstallationAdmin(db: Db, actorAccountId: string, accountId: string, now: Date): Promise<RevokeResult> {
  return withSystem(db, async (q) => {
    await lockInstallationAdmins(q);
    const target = await q.one("select 1 from accounts where id = $1 and installation_admin_at is not null", [accountId]);
    if (!target) return { ok: false, reason: "not_found" };
    const others = await q.one<{ n: number }>(
      `select count(*)::int as n from accounts a
        where a.id <> $1
          and ((a.installation_admin_at is not null
                and exists (select from users u where u.account_id = a.id and u.kind = 'member' and u.disabled_at is null))
               or (not exists (select from installation_settings where key = $2)
                   and exists (select from users u
                                 join installation_settings s on s.key = $3 and u.organization_id = (s.value #>> '{}')::uuid
                                where u.account_id = a.id and u.kind = 'member' and u.disabled_at is null and u.role in ('owner', 'admin'))))`,
      [accountId, ADMINS_EXPLICIT_KEY, FOUNDING_ORGANIZATION_KEY],
    );
    // While the list is implicit, the account itself may retain the role under the founding
    // organization's rule, so it is not the last administrator.
    const keepsByRole = await q.one(
      `select 1 from users u join installation_settings s on s.key = $2 and u.organization_id = (s.value #>> '{}')::uuid
        where u.account_id = $1 and u.kind = 'member' and u.disabled_at is null and u.role in ('owner', 'admin')
          and not exists (select from installation_settings where key = $3)`,
      [accountId, FOUNDING_ORGANIZATION_KEY, ADMINS_EXPLICIT_KEY],
    );
    if ((others?.n ?? 0) === 0 && !keepsByRole) return { ok: false, reason: "last_admin" };
    await q.exec("update accounts set installation_admin_at = null where id = $1", [accountId]);
    await recordInstallationEvent(q, now, "installation_admin_revoked", { actorAccountId, payload: { account_id: accountId, source: "panel" } });
    // Ends support access immediately with `revoked` for someone who loses the installation role,
    // unless the founding organization's rule still grants the role.
    await endSupportAccessesIfNotAllowedIn(q, accountId, now, actorAccountId);
    return { ok: true };
  });
}
