import { randomBytes } from "node:crypto";
import { explicitAdminsTransition, lockInstallationAdmins, markInstallationAdmin, type InstallationPerson } from "./accounts";
import { ADMINS_EXPLICIT_KEY, FOUNDING_ORGANIZATION_KEY, recordInstallationEvent } from "./installation";
import { copyDefaultLimits } from "./limits";
import { defaultLanguage, defaultTimezone } from "./organization-defaults";
import { hashToken } from "./password";
import { DEFAULT_SPOKEN_LANGUAGE } from "./spoken-language";
import { storableJsonText } from "./storable";
import { ORG_EVENT_KINDS, type Db, type OrgEventKind, type OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * Installation-wide organization listing, creation, and renaming (R8 design, section 3.3). Only
 * installation administrators use this. The route checks `isInstallationAdmin`. Listing is the only
 * cross-organization read (section 3.7). The first owner's invitation uses the existing invitation
 * flow inside the new organization's `withOrg`.
 */

export interface OrganizationView {
  id: string;
  name: string;
  createdAt: Date;
  suspendedAt: Date | null;
  /** Suspension reason while the organization remains suspended. */
  suspendedReason: string | null;
  /** The installer's organization (section 3.2). */
  founding: boolean;
}

/**
 * All organizations in the installation. Include only `id`, name, creation time, state with
 * suspension reason, and whether it is the founding organization.
 */
export function listOrganizations(db: Db): Promise<OrganizationView[]> {
  return withSystem(db, (q) =>
    q.many<OrganizationView>(
      `select o.id, o.name, o.created_at as "createdAt", o.suspended_at as "suspendedAt", o.suspended_reason as "suspendedReason",
              coalesce(o.id = (select (value #>> '{}')::uuid from installation_settings where key = $1), false) as founding
         from organizations o
        order by o.created_at, o.id`,
      [FOUNDING_ORGANIZATION_KEY],
    ),
  );
}

/**
 * How creating an organization now would affect the installation administrator list (section 3.2,
 * item 3).
 */
export function previewNewOrganization(db: Db): Promise<{ explicit: boolean; granted: InstallationPerson[]; losing: InstallationPerson[] }> {
  return withSystem(db, (q) => explicitAdminsTransition(q));
}

/** Records an organization audit event from `withSystem`, which has no organization. */
async function recordOrgEventFor(q: OrgQuery, organizationId: string, kind: OrgEventKind, payload: object, at: Date): Promise<void> {
  if (!ORG_EVENT_KINDS.includes(kind)) throw new Error(`Unknown organization event kind: ${JSON.stringify(kind)}`);
  // Omit `actor_user_id` because the installation administrator has no membership in the
  // organization.
  await q.exec("insert into organization_events (organization_id, at, kind, actor_user_id, payload) values ($1, $2, $3, null, $4)", [organizationId, at, kind, storableJsonText(payload)]);
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && new Set(a).size === a.length && a.every((id) => b.includes(id));

/**
 * Creates an organization for the panel or installer, copying the installation language, timezone
 * and limits. Without configured defaults, it uses English and the database timezone. Outbound calls
 * start disabled. Callers complete setup in the same `withSystem` transaction.
 */
export async function insertNewOrganization(q: OrgQuery, name: string, now: Date): Promise<string> {
  const created = await q.one<{ id: string }>("insert into organizations (name, created_at, language) values ($1, $2, $3) returning id", [name, now, (await defaultLanguage(q)) ?? DEFAULT_SPOKEN_LANGUAGE]);
  if (!created) throw new Error("Insert into organizations returned no row");
  const organizationId = created.id;
  const timezone = await defaultTimezone(q);
  if (timezone === null) await q.exec("insert into outbound_policy (organization_id, enabled) values ($1, false)", [organizationId]);
  else await q.exec("insert into outbound_policy (organization_id, enabled, timezone) values ($1, false, $2)", [organizationId, timezone]);
  await copyDefaultLimits(q, organizationId, now);
  return organizationId;
}

export interface AddOrganizationInput {
  name: string;
  actorAccountId: string;
  /**
   * What the confirmation screen showed: who gains the flag and who loses the role. If the database
   * finds a different list, return `admins_changed` and create nothing so nobody loses the role
   * without being listed by name. Ignore the preview when the list is already explicit.
   */
  shown: { granted: string[]; losing: string[] };
  /**
   * Founding organization admins that the creator adds from the same screen. Only accounts in
   * `losing` qualify.
   */
  keep: string[];
}

export type AddOrganizationResult =
  | { ok: true; organizationId: string; granted: InstallationPerson[]; kept: InstallationPerson[]; lost: InstallationPerson[] }
  | { ok: false; reason: "admins_changed" | "invalid_keep" };

/**
 * Creates an organization in one transaction. `insertNewOrganization` creates the organization,
 * disabled outbound policy, and limits row through the same path as `create-owner` (section 3.5).
 * It copies defaults, and outbound stays locked without a configured default. Writes
 * `organization_created` to both audit logs. If this is the second organization and the
 * installation administrator list is still implicit, grants the flag to active founding owners who
 * lack it and the admins selected in `keep`, then records `installation.admins_explicit_at`
 * permanently. A direct SQL insert bypasses this path and grants no administrative role.
 */
export function addOrganization(db: Db, input: AddOrganizationInput, now: Date): Promise<AddOrganizationResult> {
  const name = input.name.trim();
  if (name === "") return Promise.reject(new Error("addOrganization: the name is empty"));
  return withSystem(db, async (q) => {
    await lockInstallationAdmins(q);
    const transition = await explicitAdminsTransition(q);
    const ids = (people: InstallationPerson[]): string[] => people.map((person) => person.accountId);
    if (!transition.explicit) {
      if (!sameSet(ids(transition.granted), input.shown.granted) || !sameSet(ids(transition.losing), input.shown.losing)) return { ok: false, reason: "admins_changed" };
      if (!input.keep.every((id) => input.shown.losing.includes(id))) return { ok: false, reason: "invalid_keep" };
    } else if (input.keep.length > 0) {
      return { ok: false, reason: "invalid_keep" };
    }

    const organizationId = await insertNewOrganization(q, name, now);
    await recordInstallationEvent(q, now, "organization_created", { actorAccountId: input.actorAccountId, organizationId, payload: { name } });
    await recordOrgEventFor(q, organizationId, "organization_created", { name }, now);

    if (transition.explicit) return { ok: true, organizationId, granted: [], kept: [], lost: [] };
    for (const person of transition.granted) await markInstallationAdmin(q, person.accountId, now, { actorAccountId: input.actorAccountId, source: "second_organization" });
    const kept = transition.losing.filter((person) => input.keep.includes(person.accountId));
    for (const person of kept) await markInstallationAdmin(q, person.accountId, now, { actorAccountId: input.actorAccountId, source: "second_organization_kept" });
    // Do this last. If any earlier step fails, the list stays implicit and the transaction saves
    // nothing.
    await q.exec("insert into installation_settings (key, value, updated_at) values ($1, to_jsonb($2::timestamptz), $2)", [ADMINS_EXPLICIT_KEY, now]);
    return { ok: true, organizationId, granted: transition.granted, kept, lost: transition.losing.filter((person) => !input.keep.includes(person.accountId)) };
  });
}

/**
 * Renames the organization and records `organization_renamed` in both audit logs. Returns `false`
 * if the organization does not exist. Reusing the same name makes no writes.
 */
export function renameOrganization(db: Db, actorAccountId: string, organizationId: string, name: string, now: Date): Promise<boolean> {
  const to = name.trim();
  if (to === "") return Promise.reject(new Error("renameOrganization: the name is empty"));
  return withSystem(db, async (q) => {
    const current = await q.one<{ name: string }>("select name from organizations where id = $1 for update", [organizationId]);
    if (!current) return false;
    if (current.name === to) return true;
    await q.exec("update organizations set name = $2 where id = $1", [organizationId, to]);
    const payload = { from: current.name, to };
    await recordInstallationEvent(q, now, "organization_renamed", { actorAccountId, organizationId, payload });
    await recordOrgEventFor(q, organizationId, "organization_renamed", payload, now);
    return true;
  });
}

/** Same invitation expiration as the Team screen. */
export const FIRST_OWNER_INVITE_DAYS = 7;

export type FirstOwnerInviteResult = { ok: true; token: string } | { ok: false; reason: "not_found" | "has_members" };

/**
 * Invites the first owner of an organization created by installation administration. Use the
 * existing `invites` table and acceptance page in the organization's `withOrg`. Only the audit
 * write spans organizations. The organization must have no `member` link. After the first owner
 * joins, they invite people in Team. The email may already have an account, including the
 * inviter's. The person accepts with their existing password (`acceptInvite`). Sending a new invite
 * invalidates the previous link. Mark it `installation_invite` and record the issuer's account
 * (`created_by_account`). The invite stays valid only while the organization has nobody and the
 * account administers the installation (`CREATOR_STILL_MANAGES` in `invites.ts`). Record
 * `first_owner_invited` in the installation audit history without the token. Return the cleartext
 * token and store only its hash.
 */
export async function createFirstOwnerInvite(db: Db, actorAccountId: string, organizationId: string, invite: { email: string; name: string }, now: Date): Promise<FirstOwnerInviteResult> {
  return withOrg(db, organizationId, async (q) => {
    // Lock the organization first. Otherwise two concurrent requests could both revoke old invites
    // and leave two valid links. Use `no key update` because the audit event below comes from
    // another connection and its foreign key takes `key share` on the same row. With the `update`
    // lock (`for update`), the transaction would wait on itself.
    if (!(await q.one("select 1 from organizations where id = $1 for no key update", [organizationId]))) return { ok: false, reason: "not_found" };
    if (await q.one("select 1 from users where kind = 'member' limit 1")) return { ok: false, reason: "has_members" };
    // Only one first-owner invitation at a time. A new one invalidates the previous link for any
    // email. Two live links for an empty organization could admit two "first" owners.
    await q.exec("update invites set revoked_at = $2 where (email = $1 or installation_invite) and accepted_at is null and revoked_at is null", [invite.email, now]);
    const token = randomBytes(32).toString("base64url");
    const created = await q.one<{ id: string }>(
      `insert into invites (organization_id, email, name, role, token_hash, expires_at, created_by, installation_invite, created_by_account)
       values ($1, $2, $3, 'owner', $4, $5, null, true, $6) returning id`,
      [organizationId, invite.email, invite.name, hashToken(token), new Date(now.getTime() + FIRST_OWNER_INVITE_DAYS * 86_400_000), actorAccountId],
    );
    if (!created) throw new Error("createFirstOwnerInvite: the invite was not created");
    // Only the system role writes the installation audit log, on a separate connection. It commits
    // before the invite. If the audit write fails, roll back the invite. An audit entry without an
    // invite can happen if the final commit fails, and that entry grants no access.
    await withSystem(db, (system) =>
      recordInstallationEvent(system, now, "first_owner_invited", { actorAccountId, organizationId, payload: { invite_id: created.id, email: invite.email } }),
    );
    return { ok: true, token };
  });
}
