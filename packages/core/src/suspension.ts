import { recordOrgEvent } from "./events";
import { ORGANIZATION_STATE_LOCK_SQL, SUSPENSION_REASON_MAX, SUSPENSION_REASON_MIN, recordInstallationEvent } from "./installation";
import { KEEPS_RUNNING_WHEN_SUSPENDED, TASK_CANCELED_BY_SUSPENSION } from "./queue";
import type { Db, OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * Suspended organization (R8 design, section 3.3,
 * `docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md`). While
 * `suspended_at` is set, the organization cannot answer calls, dial, or run suspended work. Lines
 * stay registered so callers hear the unavailable announcement instead of a carrier error. The same
 * refusal code applies to inbound refusal, outbound calls, and panel routes.
 */
export const ORGANIZATION_SUSPENDED = "organization_suspended";

/**
 * Checks suspension for the transaction's organization via `withOrg`. A missing organization counts
 * as unsuspended because the caller already located it through another path and handles its absence
 * as a separate error.
 */
export async function organizationSuspended(q: OrgQuery): Promise<boolean> {
  const row = await q.one<{ suspended: boolean }>("select suspended_at is not null as suspended from organizations where id = $1", [q.organizationId]);
  return row?.suspended ?? false;
}

// Cancels this organization's `queued` tasks that suspension cancels. `$1` supplies types that keep
// running and `$2` the reason. RLS scopes the `update` to the organization in `withOrg`.
const CANCEL_QUEUED_SQL = "update tasks set status = 'canceled', last_error = $2 where status = 'queued' and not (kind = any($1::text[]))";

export type SuspendOrganizationResult =
  | { ok: true; canceledTasks: number }
  | { ok: false; reason: "invalid_reason" | "own_organization" | "not_found" | "already_suspended" | "last_active_organization" };

export type ReactivateOrganizationResult = { ok: true; canceledTasks: number } | { ok: false; reason: "not_found" | "not_suspended" | "deleting" };

/**
 * Suspends an organization in one `withOrg` transaction (R8 design, section 3.3). Sets
 * `suspended_at` and `suspended_reason`. Cancels eligible `queued` tasks
 * (`TASK_KIND_ON_SUSPENSION`) with `status = 'canceled'` and
 * `last_error = 'organization_suspended'`. Retention, erasure, and request expiration jobs stay
 * `queued` and continue to run. Records `organization_suspended` in `organization_events` with the
 * reason and count. The system role writes the installation audit log over a separate connection,
 * as for first-owner invites. It commits before suspension, and its failure rolls back suspension.
 * Refuses a reason outside 10 to 500 characters, the requester's current organization
 * (`sessionOrganizationId`), an already suspended organization, or a suspension that would leave no
 * active organizations. The route checks the installation role.
 */
export async function suspendOrganization(
  db: Db,
  input: { organizationId: string; actorAccountId: string; sessionOrganizationId: string; reason: string },
  now: Date,
): Promise<SuspendOrganizationResult> {
  const reason = input.reason.trim();
  if (reason.length < SUSPENSION_REASON_MIN || reason.length > SUSPENSION_REASON_MAX) return { ok: false, reason: "invalid_reason" };
  if (input.organizationId === input.sessionOrganizationId) return { ok: false, reason: "own_organization" };
  return withOrg(db, input.organizationId, async (q): Promise<SuspendOrganizationResult> => {
    await q.exec(ORGANIZATION_STATE_LOCK_SQL);
    // Use `no key update` because the installation event below comes from another connection and
    // its foreign key requests `key share` on this same row. The stronger `update` lock would block
    // it.
    const current = await q.one<{ suspended: boolean }>("select suspended_at is not null as suspended from organizations where id = $1 for no key update", [input.organizationId]);
    if (!current) return { ok: false, reason: "not_found" };
    if (current.suspended) return { ok: false, reason: "already_suspended" };
    const others = await withSystem(db, (system) =>
      system.one<{ n: number }>("select count(*)::int as n from organizations where suspended_at is null and id <> $1", [input.organizationId]),
    );
    if (!others || others.n === 0) return { ok: false, reason: "last_active_organization" };

    await q.exec("update organizations set suspended_at = $2, suspended_reason = $3 where id = $1", [input.organizationId, now, reason]);
    const canceledTasks = await q.exec(CANCEL_QUEUED_SQL, [KEEPS_RUNNING_WHEN_SUSPENDED, TASK_CANCELED_BY_SUSPENSION]);
    // Omit `actor_user_id` because the installation administrator who suspends the organization may
    // have no membership here.
    await recordOrgEvent(q, "organization_suspended", { reason, canceled_tasks: canceledTasks }, now);
    await withSystem(db, (system) =>
      recordInstallationEvent(system, now, "organization_suspended", {
        actorAccountId: input.actorAccountId,
        organizationId: input.organizationId,
        payload: { reason, canceled_tasks: canceledTasks },
      }),
    );
    return { ok: true, canceledTasks };
  });
}

/**
 * Reactivates a suspended organization in one `withOrg` transaction. Clears `suspended_at` and its
 * reason, cancels eligible tasks that entered `queued` during suspension with the same reason, and
 * records `organization_reactivated` in both audit logs. Tasks already `canceled` never become
 * eligible again. A deletion marker (`deleting_at`, slice 9b) returns `deleting` because deletion
 * cannot be undone. `for no key update` waits for any deletion request in progress.
 */
export async function reactivateOrganization(db: Db, input: { organizationId: string; actorAccountId: string }, now: Date): Promise<ReactivateOrganizationResult> {
  return withOrg(db, input.organizationId, async (q): Promise<ReactivateOrganizationResult> => {
    const current = await q.one<{ suspended: boolean; deleting: boolean }>(
      "select suspended_at is not null as suspended, deleting_at is not null as deleting from organizations where id = $1 for no key update",
      [input.organizationId],
    );
    if (!current) return { ok: false, reason: "not_found" };
    if (current.deleting) return { ok: false, reason: "deleting" };
    if (!current.suspended) return { ok: false, reason: "not_suspended" };
    // Cancel before reactivating so the queue still sees the organization as suspended between the
    // two statements.
    const canceledTasks = await q.exec(CANCEL_QUEUED_SQL, [KEEPS_RUNNING_WHEN_SUSPENDED, TASK_CANCELED_BY_SUSPENSION]);
    await q.exec("update organizations set suspended_at = null, suspended_reason = null where id = $1", [input.organizationId]);
    await recordOrgEvent(q, "organization_reactivated", { canceled_tasks: canceledTasks }, now);
    await withSystem(db, (system) =>
      recordInstallationEvent(system, now, "organization_reactivated", {
        actorAccountId: input.actorAccountId,
        organizationId: input.organizationId,
        payload: { canceled_tasks: canceledTasks },
      }),
    );
    return { ok: true, canceledTasks };
  });
}

/**
 * Suspension confirmation count: how many tasks would be canceled now. Returns `null` for a missing
 * organization. Reads the target organization only through `withOrg`.
 */
export function suspensionPreview(db: Db, organizationId: string): Promise<{ cancelableTasks: number } | null> {
  return withOrg(db, organizationId, async (q) => {
    if (!(await q.one("select 1 from organizations where id = $1", [organizationId]))) return null;
    const row = await q.one<{ n: number }>("select count(*)::int as n from tasks where status = 'queued' and not (kind = any($1::text[]))", [KEEPS_RUNNING_WHEN_SUSPENDED]);
    return { cancelableTasks: row?.n ?? 0 };
  });
}
