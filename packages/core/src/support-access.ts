import { administersInstallationSql, openSupportAccessesOf } from "./accounts";
import { recordInstallationEvent } from "./installation";
import { storableJsonText } from "./storable";
import { ORG_EVENT_KINDS, type Db, type OrgEventKind, type OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * Installation support access (R8 design, section 3.6,
 * `docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md`). An installation
 * administrator enters an organization for a stated reason and duration using a
 * `users.kind = 'support'` link. This file is the only writer of `kind = 'support'`. The link
 * always has role `admin`, never `owner`. Creation and reactivation clear phone and WhatsApp
 * values. It has `disabled_at` whenever no live access exists. Three independent paths end access:
 * explicit `endSupportAccess` with `ended`, the first request after expiration through panel
 * `findSession` with `expired`, and `end_support_access` scheduled at expiration. Repeating any
 * path makes no new writes. Access also ends with `revoked` if the account no longer meets
 * `supportAllowedSql`, either by losing installation administration or its last active `member`
 * link. The panel does this immediately with `endSupportAccessesIfNotAllowed`, and the session's
 * next `findSession` covers all other paths.
 */

/** Allowed durations in minutes. Expired access requires a new request with a new reason. */
export const SUPPORT_ACCESS_MINUTES = [15, 30, 60] as const;
export type SupportAccessMinutes = (typeof SUPPORT_ACCESS_MINUTES)[number];

/** Reason length in characters after trimming. */
export const SUPPORT_REASON_MIN = 10;
export const SUPPORT_REASON_MAX = 500;

/** Task type that ends access at the deadline. */
export const END_SUPPORT_ACCESS_TASK = "end_support_access";

export type SupportAccessEndCause = "ended" | "expired" | "revoked";

/**
 * Single SQL rule for support sessions. The account must administer the installation
 * (`administersInstallationSql`) and have at least one active `member` link to return to. `account`
 * is a SQL expression from code, such as a parameter or an outer query column. Never supply
 * external text. Read it once under its own alias so inner query names cannot hide it. Uses the
 * system role.
 */
export function supportAllowedSql(account: string): string {
  return `(select ${administersInstallationSql("support_rule.account_id")}
            and exists (select from users support_home
                         where support_home.account_id = support_rule.account_id and support_home.kind = 'member' and support_home.disabled_at is null)
     from (select ${account} as account_id) support_rule)`;
}

export interface StartSupportAccessInput {
  /**
   * Requester's account, which holds the installation administrator role independently of its
   * membership link.
   */
  actorAccountId: string;
  /** Requester's session on a `member` link. Move that session to the target organization. */
  sessionId: string;
  organizationId: string;
  reason: string;
  minutes: number;
}

export type StartSupportAccessResult =
  | { ok: true; supportAccessId: string; userId: string; expiresAt: Date }
  | {
      ok: false;
      reason: "not_installation_admin" | "invalid_minutes" | "invalid_reason" | "not_found" | "already_member" | "session_not_found" | "support_access_active";
    };

const isMinutes = (minutes: number): minutes is SupportAccessMinutes => (SUPPORT_ACCESS_MINUTES as readonly number[]).includes(minutes);

/** Records an organization audit event inside `withSystem`, which has no organization. */
async function recordOrgEventIn(q: OrgQuery, organizationId: string, kind: OrgEventKind, payload: object, at: Date, actorUserId: string | null): Promise<void> {
  if (!ORG_EVENT_KINDS.includes(kind)) throw new Error(`Unknown organization event kind: ${JSON.stringify(kind)}`);
  await q.exec("insert into organization_events (organization_id, at, kind, actor_user_id, payload) values ($1, $2, $3, $4, $5)", [
    organizationId,
    at,
    kind,
    actorUserId,
    storableJsonText(payload),
  ]);
}

/**
 * Starts support access in one transaction under the system role because account and session span
 * organizations. Checks installation administration, the duration (15, 30, or 60 minutes), and the
 * reason length (10 to 500 characters). Allows a suspended target organization because support is
 * for such cases. If the account already has an active or inactive `member` link in the
 * organization, return `already_member` and leave it alone. Team members use the switcher. Create
 * or reactivate its `support` link with the requester's membership name and `admin` role, with no
 * phone or WhatsApp. Insert the `support_accesses` row and move the session there with
 * `support_access_id`. Keep `last_organization_id` so the next sign-in does not enter the support
 * organization. Record `support_access_started` in both audit logs with reason and duration, and
 * queue `end_support_access` at expiration. An active access for the same link, from another
 * session on that account, returns `support_access_active`. Close an expired access that is still
 * open.
 */
export async function startSupportAccess(db: Db, input: StartSupportAccessInput, now: Date): Promise<StartSupportAccessResult> {
  if (!isMinutes(input.minutes)) return { ok: false, reason: "invalid_minutes" };
  const reason = input.reason.trim();
  if (reason.length < SUPPORT_REASON_MIN || reason.length > SUPPORT_REASON_MAX) return { ok: false, reason: "invalid_reason" };
  const minutes = input.minutes;
  return withSystem(db, async (q): Promise<StartSupportAccessResult> => {
    const admin = await q.one<{ administers: boolean }>(`select ${administersInstallationSql("$1")} as administers`, [input.actorAccountId]);
    if (admin?.administers !== true) return { ok: false, reason: "not_installation_admin" };

    // Requester's session on that account, under an active `member` link and outside any support
    // access.
    const session = await q.one<{ name: string }>(
      `select u.name from sessions s join users u on u.id = s.user_id and u.organization_id = s.organization_id
        where s.id = $1 and s.account_id = $2 and s.expires_at > $3 and s.support_access_id is null and u.kind = 'member' and u.disabled_at is null
        for update of s`,
      [input.sessionId, input.actorAccountId, now],
    );
    if (!session) return { ok: false, reason: "session_not_found" };

    const organization = await q.one("select 1 from organizations where id = $1 for key share", [input.organizationId]);
    if (!organization) return { ok: false, reason: "not_found" };

    // One link per account and organization (`users_one_membership_idx`). Refuse a `member` link
    // and reactivate a `support` link. Lock the row so concurrent requests cannot both reactivate
    // it.
    const existing = await q.one<{ id: string; kind: "member" | "support" }>(
      "select id, kind from users where organization_id = $1 and account_id = $2 for update",
      [input.organizationId, input.actorAccountId],
    );
    if (existing?.kind === "member") return { ok: false, reason: "already_member" };

    let userId: string;
    if (existing) {
      userId = existing.id;
      const open = await q.many<{ id: string; expired: boolean }>(
        "select id, expires_at <= $3 as expired from support_accesses where organization_id = $1 and user_id = $2 and ended_at is null",
        [input.organizationId, userId, now],
      );
      if (open.some((access) => !access.expired)) return { ok: false, reason: "support_access_active" };
      for (const access of open) await endInTransaction(q, access.id, now, "expired");
      // Reactivate with phone and WhatsApp both null and role `admin`, without copying those
      // details from the account.
      await q.exec("update users set role = 'admin', name = $3, phone_e164 = null, whatsapp_e164 = null, disabled_at = null where id = $1 and organization_id = $2 and kind = 'support'", [
        userId,
        input.organizationId,
        session.name,
      ]);
    } else {
      // Copy the account email as with every link because the column is required. Do not copy other
      // account fields.
      const created = await q.one<{ id: string }>(
        `insert into users (organization_id, account_id, kind, email, name, role, phone_e164, whatsapp_e164)
         select $1, a.id, 'support', a.email, $3, 'admin', null, null from accounts a where a.id = $2 returning id`,
        [input.organizationId, input.actorAccountId, session.name],
      );
      if (!created) return { ok: false, reason: "not_installation_admin" };
      userId = created.id;
    }

    const expiresAt = new Date(now.getTime() + minutes * 60_000);
    const access = await q.one<{ id: string }>(
      "insert into support_accesses (organization_id, user_id, reason, started_at, expires_at) values ($1, $2, $3, $4, $5) returning id",
      [input.organizationId, userId, reason, now, expiresAt],
    );
    if (!access) throw new Error("startSupportAccess: the access was not recorded");

    // Only the requester's session. Leave `last_organization_id` as it was.
    const moved = await q.exec("update sessions set organization_id = $2, user_id = $3, support_access_id = $4 where id = $1", [input.sessionId, input.organizationId, userId, access.id]);
    if (moved !== 1) throw new Error("startSupportAccess: the session did not move");

    const detail = { support_access_id: access.id, reason, minutes, expires_at: expiresAt.toISOString() };
    await recordOrgEventIn(q, input.organizationId, "support_access_started", detail, now, userId);
    await recordInstallationEvent(q, now, "support_access_started", { actorAccountId: input.actorAccountId, organizationId: input.organizationId, payload: detail });

    // Follows `expire_approval`: create the task with the access and run it at expiration.
    await q.exec("insert into tasks (organization_id, kind, payload, run_at) values ($1, $2, $3, $4)", [
      input.organizationId,
      END_SUPPORT_ACCESS_TASK,
      JSON.stringify({ supportAccessId: access.id }),
      expiresAt,
    ]);
    return { ok: true, supportAccessId: access.id, userId, expiresAt };
  });
}

/**
 * Ends support access in one transaction. Returns `false` without writing if access is missing,
 * already ended, or has reason `expired` before its deadline. With `revoked`, `actorAccountId`
 * identifies who removed installation administration, or is null when the support session detects
 * the change.
 */
export function endSupportAccess(db: Db, supportAccessId: string, now: Date, cause: SupportAccessEndCause, actorAccountId: string | null = null): Promise<boolean> {
  return withSystem(db, (q) => endInTransaction(q, supportAccessId, now, cause, actorAccountId));
}

/**
 * Signing out deletes the token's session in one transaction regardless of its state, including
 * expired sessions, deactivated users, and ended support access. If support access is still open,
 * end it first with `expired` after the deadline or `ended` before it. An unknown token changes
 * nothing.
 */
export function signOut(db: Db, tokenHash: string, now: Date): Promise<void> {
  return withSystem(db, async (q) => {
    const session = await q.one<{ supportAccessId: string | null; expired: boolean }>(
      `select sa.id as "supportAccessId", coalesce(sa.expires_at <= $2, false) as expired
         from sessions s
         left join support_accesses sa on sa.organization_id = s.organization_id and sa.id = s.support_access_id and sa.ended_at is null
        where s.token_hash = $1
        for update of s`,
      [tokenHash, now],
    );
    if (session?.supportAccessId) await endInTransaction(q, session.supportAccessId, now, session.expired ? "expired" : "ended");
    await q.exec("delete from sessions where token_hash = $1", [tokenHash]);
  });
}

/**
 * End all open support accesses for the account with `revoked` when it no longer meets
 * `supportAllowedSql`. Call after removing installation administration or deactivating a link, with
 * the actor in `actorAccountId`. Returns the count ended. `endSupportAccessesIfNotAllowedIn` runs
 * as the system role inside the caller's transaction.
 */
export function endSupportAccessesIfNotAllowed(db: Db, accountId: string, now: Date, actorAccountId: string | null): Promise<number> {
  return withSystem(db, (q) => endSupportAccessesIfNotAllowedIn(q, accountId, now, actorAccountId));
}

export async function endSupportAccessesIfNotAllowedIn(q: OrgQuery, accountId: string, now: Date, actorAccountId: string | null): Promise<number> {
  const rule = await q.one<{ allowed: boolean }>(`select ${supportAllowedSql("$1::uuid")} as allowed`, [accountId]);
  if (rule?.allowed === true) return 0;
  let ended = 0;
  for (const id of await openSupportAccessesOf(q, accountId)) if (await endInTransaction(q, id, now, "revoked", actorAccountId)) ended += 1;
  return ended;
}

/**
 * Ends access in the caller's system-role transaction. Set `ended_at` to `now` when ended
 * explicitly or when administration is revoked, never past expiration. Use `expires_at` for
 * expiration. Set `disabled_at` on the support link and record `support_access_ended` in both audit
 * logs with the cause. Return each session to the organization it would use for login. Use
 * `last_organization_id` if its `member` link there is active, otherwise the oldest active `member`
 * link. Without one, delete the session. `where ended_at is null` lets only one path update the
 * row. Other paths find nothing and make no writes.
 */
async function endInTransaction(q: OrgQuery, supportAccessId: string, now: Date, cause: SupportAccessEndCause, revokedBy: string | null = null): Promise<boolean> {
  const ended = await q.one<{ organizationId: string; userId: string; endedAt: Date }>(
    `update support_accesses
        set ended_at = case when $3::text = 'expired' then expires_at else least($2::timestamptz, expires_at) end
      where id = $1 and ended_at is null and ($3::text <> 'expired' or expires_at <= $2::timestamptz)
      returning organization_id as "organizationId", user_id as "userId", ended_at as "endedAt"`,
    [supportAccessId, now, cause],
  );
  if (!ended) return false;

  // Get the account from the support link in the same statement that disables it.
  const link = await q.one<{ accountId: string }>(
    "update users set disabled_at = coalesce(disabled_at, $3) where id = $1 and organization_id = $2 and kind = 'support' returning account_id as \"accountId\"",
    [ended.userId, ended.organizationId, now],
  );
  if (!link) throw new Error("endSupportAccess: the support link was not found");
  const accountId = link.accountId;

  const detail = { support_access_id: supportAccessId, cause, ended_at: ended.endedAt.toISOString() };
  // The support person is the actor when they end access. Expiration has no actor. Revocation
  // identifies whoever removed installation administration in the installation audit, because the
  // organization does not know them.
  await recordOrgEventIn(q, ended.organizationId, "support_access_ended", detail, now, cause === "ended" ? ended.userId : null);
  await recordInstallationEvent(q, now, "support_access_ended", {
    actorAccountId: cause === "ended" ? accountId : cause === "revoked" ? revokedBy : null,
    organizationId: ended.organizationId,
    payload: detail,
  });

  await q.exec(
    `update sessions s set organization_id = home.organization_id, user_id = home.id, support_access_id = null
       from (select u.organization_id, u.id
               from users u join accounts a on a.id = u.account_id
              where u.account_id = $2 and u.kind = 'member' and u.disabled_at is null
              order by (u.organization_id = a.last_organization_id) desc nulls last, u.created_at, u.id
              limit 1) home
      where s.support_access_id = $1`,
    [supportAccessId, accountId],
  );
  await q.exec("delete from sessions where support_access_id = $1", [supportAccessId]);
  return true;
}

/**
 * Support access as the organization sees it (Team, "Support access" section, slice 5d). The
 * support person is identified by the support link's `userId`. Slice 5d covers their name.
 */
export interface SupportAccessView {
  id: string;
  userId: string;
  reason: string;
  startedAt: Date;
  expiresAt: Date;
  endedAt: Date | null;
}

/** Support accesses received by the organization, newest first, through `withOrg`. */
export function listSupportAccesses(db: Db, organizationId: string): Promise<SupportAccessView[]> {
  return withOrg(db, organizationId, (q) =>
    q.many<SupportAccessView>(
      `select id, user_id as "userId", reason, started_at as "startedAt", expires_at as "expiresAt", ended_at as "endedAt"
         from support_accesses order by started_at desc, id`,
    ),
  );
}
