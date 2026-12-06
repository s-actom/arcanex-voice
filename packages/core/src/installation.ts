import { rm } from "node:fs/promises";
import path from "node:path";
import { wakeTaskRunner } from "./queue";
import type { Clock, Db, OrgQuery } from "./types";
import { withSystem } from "./with-org";

/**
 * Installation-wide layer (R8 design, section 3.9). All operations here span organizations and run
 * as the system role. `installation_settings` and `installation_events` have no `organization_id`,
 * and `deskvoice_app` has no privileges on them.
 */

/** Closed vocabulary for installation audit events (section 3.8). */
export const INSTALLATION_EVENT_KINDS = [
  "installation_admin_granted",
  "installation_admin_revoked",
  "organization_created",
  "organization_renamed",
  "first_owner_invited",
  "organization_suspended",
  "organization_reactivated",
  "organization_deletion_started",
  "organization_deleted",
  "call_to_deleted_organization",
  "organization_limits_changed",
  "installation_setting_changed",
  "support_access_started",
  "support_access_ended",
  "update_requested",
  "trunk_overlap_refused",
  "trunk_overlap_confirmed",
  "trunk_overlap_many_checks",
] as const;
export type InstallationEventKind = (typeof INSTALLATION_EVENT_KINDS)[number];

/** The installer's organization. Set once and never changed (section 3.2). */
export const FOUNDING_ORGANIZATION_KEY = "installation.founding_organization_id";
/** Default limits for a new organization (section 3.5, `defaultLimits` in `limits.ts`). */
export const DEFAULT_LIMITS_KEY = "defaults.limits";
/**
 * Default time zone for new organizations (section 3.5, `defaultTimezone` in
 * `organization-defaults.ts`).
 */
export const DEFAULT_TIMEZONE_KEY = "defaults.timezone";
/**
 * Default language for new organizations (section 3.5, `defaultLanguage` in
 * `organization-defaults.ts`).
 */
export const DEFAULT_LANGUAGE_KEY = "defaults.language";
/**
 * Time the installation administrator list became explicit. This value is never cleared (section
 * 3.2).
 */
export const ADMINS_EXPLICIT_KEY = "installation.admins_explicit_at";

/** Records an installation event. `q` must come from `withSystem`. */
export async function recordInstallationEvent(
  q: OrgQuery,
  at: Date,
  kind: InstallationEventKind,
  detail: { actorAccountId?: string | null; organizationId?: string | null; payload?: Record<string, unknown> } = {},
): Promise<void> {
  if (!INSTALLATION_EVENT_KINDS.includes(kind)) throw new Error(`Unknown installation event kind: ${JSON.stringify(kind)}`);
  await q.exec("insert into installation_events (at, kind, actor_account_id, organization_id, payload) values ($1, $2, $3, $4, $5)", [
    at,
    kind,
    detail.actorAccountId ?? null,
    detail.organizationId ?? null,
    detail.payload ?? {},
  ]);
}

/**
 * Sets the founding organization if none exists. On a fresh install the migration finds no
 * organizations, so `create-owner` creates the organization and calls this function in the same
 * transaction. Direct SQL inserts bypass this function and grant no administrative role. Returns
 * `true` when it wrote the setting. `q` must come from `withSystem`.
 */
export async function recordFoundingOrganization(q: OrgQuery, organizationId: string): Promise<boolean> {
  const recorded = await q.exec("insert into installation_settings (key, value) values ($1, to_jsonb($2::text)) on conflict (key) do nothing", [
    FOUNDING_ORGANIZATION_KEY,
    organizationId,
  ]);
  return recorded === 1;
}

export interface UpdateRequestView {
  id: string;
  status: string;
  fromVersion: string;
  targetVersion: string;
  toVersion: string | null;
  detail: string | null;
  outputKept: boolean;
  requestedAt: Date;
  acceptedAt: Date | null;
  finishedAt: Date | null;
}

/**
 * The installation's latest update request (section 3.11). The row belongs to the requesting
 * organization, but the update applies to all organizations. Someone who switches organizations
 * after requesting an update can still see its progress. The caller decides who can see `detail`.
 */
export function latestUpdateRequest(db: Db): Promise<UpdateRequestView | null> {
  return withSystem(db, (q) =>
    q.one<UpdateRequestView>(
      `select id, status, from_version as "fromVersion", target_version as "targetVersion", to_version as "toVersion", detail, output_kept as "outputKept",
              requested_at as "requestedAt", accepted_at as "acceptedAt", finished_at as "finishedAt"
         from update_requests order by requested_at desc limit 1`,
    ),
  );
}

/**
 * Whether the installation administrator list is already explicit (section 3.2). Uses stored state
 * and ignores the organization count.
 */
export function adminsExplicit(db: Db): Promise<boolean> {
  return withSystem(db, async (q) => (await q.one("select 1 from installation_settings where key = $1", [ADMINS_EXPLICIT_KEY])) !== null);
}

/**
 * Records the update request and `update_requested` in the installation audit log in the same
 * transaction (section 3.11). The row remains in the requesting organization, and `requested_by`
 * references the person's membership there. The audit log records both organization and account.
 * The caller has already checked role and password. Throws code `23505` if the installation already
 * has an open request.
 */
export function requestInstallationUpdate(
  db: Db,
  request: { organizationId: string; userId: string; fromVersion: string; targetVersion: string },
  now: Date,
): Promise<UpdateRequestView> {
  return withSystem(db, async (q) => {
    const row = await q.one<UpdateRequestView & { accountId: string }>(
      `insert into update_requests (organization_id, requested_by, from_version, target_version, requested_at)
       select u.organization_id, u.id, $3, $4, $5 from users u where u.id = $2 and u.organization_id = $1 and u.kind = 'member'
       returning id, status, from_version as "fromVersion", target_version as "targetVersion", to_version as "toVersion", detail, output_kept as "outputKept",
                 requested_at as "requestedAt", accepted_at as "acceptedAt", finished_at as "finishedAt",
                 (select account_id from users where id = $2) as "accountId"`,
      [request.organizationId, request.userId, request.fromVersion, request.targetVersion, now],
    );
    if (!row) throw new Error("requestInstallationUpdate: the user is not a member of this organization");
    const { accountId, ...view } = row;
    await recordInstallationEvent(q, now, "update_requested", {
      actorAccountId: accountId,
      organizationId: request.organizationId,
      payload: { request_id: view.id, from_version: request.fromVersion, target_version: request.targetVersion },
    });
    return view;
  });
}

export interface InstallationEventView {
  id: string;
  at: Date;
  kind: InstallationEventKind;
  /**
   * Email of the account that acted, or `null` for migrations, commands run from the VPS, or
   * deleted accounts.
   */
  actorEmail: string | null;
  organizationId: string | null;
  /** Current organization name, or `null` if it no longer exists. */
  organizationName: string | null;
  /** Email of the account that gained or lost the flag (`payload.account_id`), if it still exists. */
  subjectEmail: string | null;
  payload: Record<string, unknown>;
}

export const INSTALLATION_EVENTS_PAGE = 100;

/** Installation audit log, newest first, paginated. `before` is the ID of the last entry shown. */
export function listInstallationEvents(db: Db, before?: string): Promise<InstallationEventView[]> {
  return withSystem(db, (q) =>
    q.many<InstallationEventView>(
      `select e.id::text as id, e.at, e.kind, a.email::text as "actorEmail", e.organization_id as "organizationId", o.name as "organizationName",
              t.email::text as "subjectEmail", e.payload
         from installation_events e
         left join accounts a on a.id = e.actor_account_id
         left join accounts t on t.id::text = e.payload->>'account_id'
         left join organizations o on o.id = e.organization_id
        where ($1::bigint is null or e.id < $1::bigint)
        order by e.id desc
        limit $2`,
      [before ?? null, INSTALLATION_EVENTS_PAGE],
    ),
  );
}

/** Suspension and deletion reason length in characters after trimming (section 3.3). */
export const SUSPENSION_REASON_MIN = 10;
export const SUSPENSION_REASON_MAX = 500;

/**
 * Serializes organization state changes in the installation, including suspension and deletion
 * requests. Two requests in different organizations could otherwise both see the other organization
 * as active and leave none active. The transaction holds the lock until it commits. Keep its
 * original suspension name because changing the text changes the lock.
 */
export const ORGANIZATION_STATE_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended('deskvoice:organization_suspension', 0))";

export type RequestOrganizationDeletionResult =
  | { ok: true }
  | {
      ok: false;
      reason: "not_found" | "not_suspended" | "already_deleting" | "name_mismatch" | "invalid_reason" | "last_organization" | "update_request_open";
    };

/**
 * Requests organization deletion (section 3.3 and "Slice 9" of the R8 design). Writes the deletion
 * marker (`deleting_at`, `deleting_reason`, `deleting_by`) and `organization_deletion_started` to
 * the installation audit log in one transaction under the suspension lock. From then on
 * reactivation is refused, and the routine (`apps/routines`) finishes with
 * `executeOrganizationDeletion`. Commit wakes the routine. Refuse without writing if the
 * organization is missing, is not suspended, or already has a marker, if the typed name differs
 * after `trim` using a case-sensitive comparison, if the reason is outside 10 to 500 characters, if
 * this is the last unmarked organization, or if its update is `requested` or `running` (section
 * 3.11). The route checks the installation role.
 */
export function requestOrganizationDeletion(
  db: Db,
  input: { organizationId: string; typedName: string; reason: string; accountId: string; now: Date },
): Promise<RequestOrganizationDeletionResult> {
  return withSystem(db, async (q): Promise<RequestOrganizationDeletionResult> => {
    await q.exec(ORGANIZATION_STATE_LOCK_SQL);
    const current = await q.one<{ name: string; suspended: boolean; deleting: boolean }>(
      "select name, suspended_at is not null as suspended, deleting_at is not null as deleting from organizations where id = $1 for update",
      [input.organizationId],
    );
    if (!current) return { ok: false, reason: "not_found" };
    if (current.deleting) return { ok: false, reason: "already_deleting" };
    if (!current.suspended) return { ok: false, reason: "not_suspended" };
    if (input.typedName.trim() !== current.name.trim()) return { ok: false, reason: "name_mismatch" };
    const reason = input.reason.trim();
    if (reason.length < SUSPENSION_REASON_MIN || reason.length > SUSPENSION_REASON_MAX) return { ok: false, reason: "invalid_reason" };
    const others = await q.one<{ n: number }>("select count(*)::int as n from organizations where deleting_at is null and id <> $1", [input.organizationId]);
    if (!others || others.n === 0) return { ok: false, reason: "last_organization" };
    if (await q.one("select 1 from update_requests where organization_id = $1 and status in ('requested', 'running') limit 1", [input.organizationId])) {
      return { ok: false, reason: "update_request_open" };
    }

    await q.exec("update organizations set deleting_at = $2, deleting_reason = $3, deleting_by = $4 where id = $1", [
      input.organizationId,
      input.now,
      reason,
      input.accountId,
    ]);
    await recordInstallationEvent(q, input.now, "organization_deletion_started", {
      actorAccountId: input.accountId,
      organizationId: input.organizationId,
      payload: { name: current.name, reason },
    });
    await wakeTaskRunner(q);
    return { ok: true };
  });
}

/** Dependencies `executeOrganizationDeletion` needs outside the database. */
export interface OrganizationDeletionDeps {
  db: Db;
  clock: Clock;
  /** Recordings directory. Deletes the entire organization subdirectory (`<recordingsDir>/<id>`). */
  recordingsDir: string;
  /**
   * Tears down the organization's WhatsApp session in WAHA (`logout`, then `stop` and `delete`). A
   * missing session counts as complete. Throwing means retry and leaves the database in place. WAHA
   * downtime counts as complete when no organization wants the service
   * (`endWhatsAppSessionUnlessUnused`).
   */
  endWhatsAppSession(organizationId: string): Promise<void>;
  /** Test hook that interrupts execution after a step to simulate a restart. */
  afterStep?: (step: OrganizationDeletionStep) => Promise<void> | void;
}

/**
 * Whether any organization in the installation wants WhatsApp (`whatsapp_sessions.service_wanted`),
 * including ones marked for deletion. Returns a boolean under the system role.
 */
export async function whatsappServiceWanted(db: Db): Promise<boolean> {
  return withSystem(db, async (q) => (await q.one("select 1 as wanted from whatsapp_sessions where service_wanted limit 1")) !== null);
}

/**
 * Deletion step 2 when WAHA is down (adjustment 1 of 9b). WAHA uses the Compose `whatsapp` profile
 * and does not start by default, but the installer always generates the key. Without this case, an
 * installation without WhatsApp could stay marked for deletion indefinitely. `end` tears down the
 * session. `isUnreachable` identifies an unavailable or unresponsive WAHA. Treat that failure as
 * complete when no organization wants the service. This lets the kit agent leave WAHA stopped.
 * Turning off the service requires disconnecting first, which performs logout, and WAHA resumes
 * only sessions that were running. If any organization wants the service, or if another failure
 * occurs such as a rejected key or a WAHA error, throw so deletion can retry.
 */
export async function endWhatsAppSessionUnlessUnused(db: Db, end: () => Promise<void>, isUnreachable: (error: unknown) => boolean): Promise<void> {
  try {
    await end();
  } catch (error) {
    if (isUnreachable(error) && !(await whatsappServiceWanted(db))) return;
    throw error;
  }
}

/** Steps with side effects, in order: 2 is WAHA, 3 is recordings, 4 is `delete`, and 5 is accounts. */
export type OrganizationDeletionStep = 2 | 3 | 4 | 5;

export type ExecuteOrganizationDeletionResult =
  /** This run deleted the organization. */
  | { status: "deleted"; counts: Record<string, number>; deletedAccounts: number }
  /** An external step failed. No database rows were deleted, and the routine retries. */
  | { status: "retry"; step: "whatsapp" | "whatsapp_calls" | "recordings"; error: string }
  /** The organization has no deletion marker or was already deleted. No action was needed. */
  | { status: "nothing_to_do" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

// Tables that deletion cascades in slice 9a: a foreign key on `organization_id` references
// `organizations (id)` with `on delete cascade`. Query the catalog, as in the 9a test, so the count
// automatically includes future tables. Exclude `installation_events`, which uses
// `on delete set null`.
const CASCADED_TABLES_SQL = `
  select c.conrelid::regclass::text as name
    from pg_constraint c
   where c.contype = 'f' and c.confrelid = 'public.organizations'::regclass and c.confdeltype = 'c'
     and c.conkey = array[(select a.attnum from pg_attribute a where a.attrelid = c.conrelid and a.attname = 'organization_id' and not a.attisdropped)]
   order by 1`;

/**
 * Finishes deletion of an organization marked for deletion (R8 design, section 3.3 and slice 9).
 * Each step can be repeated after a restart.
 *
 * 2. End the WhatsApp session (`deps.endWhatsAppSession`). If WAHA is down, return `retry` before
 *    deleting the organization. Otherwise a live session with no owner could leave a device listed
 *    under "Linked devices". Next, handle WhatsApp calls (slice 9b2). While `whatsapp_call_sessions`
 *    still has `wacalls_session_id`, return `retry` (`whatsapp_calls`). Only the voice process has
 *    the WaCalls token. It unpairs the organization and clears the row
 *    (`apps/voice/src/whatsapp-calls-deletion.ts`). Deleting the row first could let the server
 *    agent turn off WaCalls while the device is still paired.
 * 3. Remove the entire recordings directory (`<recordingsDir>/<id>`). A missing directory counts
 *    as complete.
 * 4. Run `delete from organizations ... and deleting_at is not null` under the system role. The
 *    cascade from slice 9a removes the remaining organization data.
 * 5. Among accounts linked to the organization, delete those left without links or the
 *    installation administrator flag.
 * 6. Record `organization_deleted` in the installation audit log with the name, reason, row
 *    counts, and number of deleted accounts. Leave out email addresses.
 *
 * Read the counts and accounts (step 1 of the design) just before `delete` in the same transaction
 * as steps 4 to 6. The transaction commits everything together so a restart cannot leave the
 * organization deleted while its orphaned accounts or audit entry are pending. It records
 * deletion only once.
 *
 * Before any step, check that the organization is still marked for deletion so an active
 * organization cannot lose its WhatsApp session or recordings here.
 */
export async function executeOrganizationDeletion(deps: OrganizationDeletionDeps, organizationId: string): Promise<ExecuteOrganizationDeletionResult> {
  if (!UUID.test(organizationId)) throw new Error(`executeOrganizationDeletion: invalid organization id ${JSON.stringify(organizationId)}`);
  const pending = await withSystem(deps.db, (q) => q.one("select 1 from organizations where id = $1 and deleting_at is not null", [organizationId]));
  if (!pending) return { status: "nothing_to_do" };

  try {
    await deps.endWhatsAppSession(organizationId);
  } catch (error) {
    return { status: "retry", step: "whatsapp", error: error instanceof Error ? error.message : String(error) };
  }
  await deps.afterStep?.(2);

  // For WhatsApp calls, wait for the voice process to unpair the session (slice 9b2).
  const pairedCalls = await withSystem(deps.db, (q) => q.one("select 1 from whatsapp_call_sessions where organization_id = $1 and wacalls_session_id is not null", [organizationId]));
  if (pairedCalls) return { status: "retry", step: "whatsapp_calls", error: "waiting for the voice process to unpair WhatsApp calls" };

  try {
    await rm(path.join(deps.recordingsDir, organizationId), { recursive: true, force: true });
  } catch (error) {
    return { status: "retry", step: "recordings", error: error instanceof Error ? error.message : String(error) };
  }
  await deps.afterStep?.(3);

  return withSystem(deps.db, async (q): Promise<ExecuteOrganizationDeletionResult> => {
    // Read regardless of the deletion marker. The `delete` below enforces the marker check.
    const org = await q.one<{ name: string; reason: string | null; by: string | null; at: Date | null }>(
      "select name, deleting_reason as reason, deleting_by as by, deleting_at as at from organizations where id = $1 for update",
      [organizationId],
    );
    // Another process finished deletion while this process was talking to WAHA.
    if (!org) return { status: "nothing_to_do" };

    // Step 1: counts for each cascaded table and the accounts linked here.
    const tables = await q.many<{ name: string }>(CASCADED_TABLES_SQL);
    const counts: Record<string, number> = {};
    for (const { name } of tables) {
      const row = await q.one<{ n: number }>(`select count(*)::int as n from ${quoteIdent(name)} where organization_id = $1`, [organizationId]);
      counts[name] = row?.n ?? 0;
    }
    const linked = (await q.many<{ id: string }>("select distinct account_id as id from users where organization_id = $1 and account_id is not null", [organizationId])).map(
      (row) => row.id,
    );

    // Never delete an organization without the deletion marker, even if direct SQL removed it after
    // the initial check. Reading the counts made no writes, and the transaction ends without a
    // change.
    const deleted = await q.exec("delete from organizations where id = $1 and deleting_at is not null", [organizationId]);
    if (deleted !== 1) return { status: "nothing_to_do" };
    await deps.afterStep?.(4);

    const accounts = await q.exec(
      `delete from accounts a
        where a.id = any($1::uuid[]) and a.installation_admin_at is null
          and not exists (select from users u where u.account_id = a.id)`,
      [linked],
    );
    await deps.afterStep?.(5);

    const now = deps.clock.now();
    await recordInstallationEvent(q, now, "organization_deleted", {
      actorAccountId: org.by,
      // Null because the organization was just deleted and the key uses `on delete set null` (slice
      // 9a). Keep its ID in the payload.
      organizationId: null,
      payload: { organization_id: organizationId, name: org.name, reason: org.reason, requested_at: org.at, counts, deleted_accounts: accounts },
    });
    return { status: "deleted", counts, deletedAccounts: accounts };
  });
}

/**
 * Whether the organization no longer exists after the deletion cascade. Use the system role because
 * there may be no organization to open. Returns a boolean (slice 9b2). A WhatsApp call received on
 * a deleted organization's session cannot write to `calls` without violating the foreign key.
 */
export async function organizationGone(db: Db, organizationId: string): Promise<boolean> {
  return withSystem(db, async (q) => (await q.one("select 1 from organizations where id = $1", [organizationId])) === null);
}

/**
 * Records in the installation audit log that a WhatsApp call reached a deleted organization and
 * heard the unavailable message (slice 9b2). Includes only the organization ID and channel, with no
 * caller number, destination number, or WaCalls ID.
 */
export async function recordCallToDeletedOrganization(db: Db, organizationId: string, now: Date): Promise<void> {
  await withSystem(db, (q) =>
    recordInstallationEvent(q, now, "call_to_deleted_organization", { organizationId: null, payload: { organization_id: organizationId, channel: "whatsapp" } }),
  );
}
