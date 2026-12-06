import { costTotal, organizationDays, type CostTotal, type DayRange } from "./costs";
import { DEFAULT_LIMITS_KEY, recordInstallationEvent } from "./installation";
import type { Db, OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * Organization limits (R8 design, section 3.4,
 * `docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md`). Installation
 * administrators can write the limits. The organization can only read them (`organization_limits`
 * grants no writes to `deskvoice_app`). A missing row or null column means unlimited. Lowering a
 * limit below current usage only blocks further creation. Slice 7a covers `maxTrunks` and
 * `maxAgents`. Slice 7b covers `outboundAllowed`: `true` lets the organization decide whether to
 * enable outbound calls. `false` disables them and locks the switch. It leaves `outbound_policy`
 * intact. The policy route and the voice process's single gate `checkOutboundAllowed` enforce it.
 * Slice 7c covers the monthly cap, `monthlySpendCapCents`, checked at call start by
 * `spendCapReached`.
 */
export interface OrganizationLimits {
  monthlySpendCapCents: number | null;
  maxTrunks: number | null;
  maxAgents: number | null;
  outboundAllowed: boolean;
}

/** Counts of resources with limits. */
export type LimitKind = "trunks" | "agents";

/** Refusal code shared by the line and agent routes. */
export const ORGANIZATION_LIMIT_REACHED = "organization_limit_reached";

/** Outbound lock refusal (7b), shared by the voice process and the policy route. */
export const OUTBOUND_NOT_ALLOWED = "outbound_not_allowed";

/** Monthly spend cap refusal (7c), shared by the four entry points and `calls.end_reason`. */
export const SPEND_CAP_REACHED = "spend_cap_reached";

/** Fields that can change. `outboundAllowed` rejects null because the column is `not null`. */
export interface OrganizationLimitsPatch {
  monthlySpendCapCents?: number | null;
  maxTrunks?: number | null;
  maxAgents?: number | null;
  outboundAllowed?: boolean;
}

const NO_LIMITS: OrganizationLimits = { monthlySpendCapCents: null, maxTrunks: null, maxAgents: null, outboundAllowed: true };

// Coluna e tabela de cada coisa com limite. Texto fixo daqui: nada de fora entra no SQL.
const COLUMN_OF = { monthlySpendCapCents: "monthly_spend_cap_cents", maxTrunks: "max_trunks", maxAgents: "max_agents", outboundAllowed: "outbound_allowed" } as const;
const TABLE_OF: Record<LimitKind, { table: string; field: "maxTrunks" | "maxAgents" }> = {
  trunks: { table: "trunks", field: "maxTrunks" },
  agents: { table: "agents", field: "maxAgents" },
};

const LIMITS_SQL = `select monthly_spend_cap_cents as "monthlySpendCapCents", max_trunks as "maxTrunks", max_agents as "maxAgents", outbound_allowed as "outboundAllowed"
                      from organization_limits where organization_id = $1`;

/** Limits for the transaction's organization (`withOrg`). No row means unlimited. */
export async function organizationLimits(q: OrgQuery): Promise<OrganizationLimits> {
  if (q.organizationId === "") throw new Error("organizationLimits: needs a transaction of the organization (withOrg)");
  return (await q.one<OrganizationLimits & Record<string, unknown>>(LIMITS_SQL, [q.organizationId])) ?? { ...NO_LIMITS };
}

export type BelowLimitResult = { ok: true } | { ok: false; kind: LimitKind; count: number; limit: number };

/**
 * Before creating a phone line or agent, check whether the transaction's organization has room.
 * Call before the `insert` in the same transaction. Locks the organization row with
 * `for no key update`, as `inboundLimitReached` does. Concurrent requests wait and the second
 * counts the first. Allows creation without a limit and refuses at or above the limit.
 */
export async function assertBelowLimit(q: OrgQuery, kind: LimitKind): Promise<BelowLimitResult> {
  if (q.organizationId === "") throw new Error("assertBelowLimit: needs a transaction of the organization (withOrg)");
  await q.one("select 1 as locked from organizations where id = $1 for no key update", [q.organizationId]);
  const limit = (await organizationLimits(q))[TABLE_OF[kind].field];
  if (limit === null) return { ok: true };
  const row = await q.one<{ n: number }>(`select count(*)::int as n from ${TABLE_OF[kind].table} where organization_id = $1`, [q.organizationId]);
  const count = row?.n ?? 0;
  return count >= limit ? { ok: false, kind, count, limit } : { ok: true };
}

export interface MonthCost extends DayRange, CostTotal {}

/**
 * Current-month cost for the transaction's organization, from day 1 through today in its time zone.
 * Uses the same `costTotal` as the Costs view and installation overview.
 */
export async function monthCost(q: OrgQuery, now: Date): Promise<MonthCost> {
  const days = await organizationDays(q, now);
  const month = { from: days.monthStart, to: days.today };
  return { ...month, ...(await costTotal(q, month)) };
}

export type SpendCapCheck = { reached: false } | { reached: true; capCents: number; spentMicrocents: number };

/**
 * Monthly spend cap (R8 design, section 3.4, slice 7c), checked when each call starts in the
 * organization's `withOrg` transaction. A missing limits row or null cap means unlimited and skips
 * the sum. When set, total the current month with `monthCost` and refuse at the cap. Convert the
 * cap to microcents for comparison without rounding the total. A cap of 0 refuses every call. The
 * total includes estimates and excludes unmeasured usage, so the cap is approximate. Calls already
 * in progress keep running if spend reaches the cap. The agent's per-call cap limits those calls.
 * When the gate already read `organizationLimits(q)` in the same transaction, as outbound and
 * callbacks do for the lock, pass `limits` to reuse it. With no cap, issue no further query.
 */
export async function spendCapReached(q: OrgQuery, now: Date, limits?: OrganizationLimits): Promise<SpendCapCheck> {
  if (q.organizationId === "") throw new Error("spendCapReached: needs a transaction of the organization (withOrg)");
  const capCents = (limits ?? (await organizationLimits(q))).monthlySpendCapCents;
  if (capCents === null) return { reached: false };
  const spentMicrocents = (await monthCost(q, now)).microcents;
  return spentMicrocents >= capCents * 1_000_000 ? { reached: true, capCents, spentMicrocents } : { reached: false };
}

export interface OrganizationLimitsView {
  limits: OrganizationLimits;
  /** Current organization usage for each resource with a limit. */
  usage: Record<LimitKind, number>;
}

/** Limits and usage of the transaction's organization (`withOrg`), as read by Settings. */
export async function organizationLimitsUsage(q: OrgQuery): Promise<OrganizationLimitsView> {
  const usage = await q.one<{ trunks: number; agents: number }>(
    "select (select count(*)::int from trunks where organization_id = $1) as trunks, (select count(*)::int from agents where organization_id = $1) as agents",
    [q.organizationId],
  );
  return { limits: await organizationLimits(q), usage: { trunks: usage?.trunks ?? 0, agents: usage?.agents ?? 0 } };
}

export interface InstallationLimitsView extends OrganizationLimitsView {
  /**
   * Organization choice in `outbound_policy`. A missing row means disabled. This code only reads
   * it.
   */
  outboundPolicyEnabled: boolean;
  /** Current-month cost that is checked against the cap (`monthCost`). */
  monthCost: MonthCost;
}

/**
 * Organization limits and usage for installation administration. Includes the organization's
 * outbound setting so the panel can show what will apply when unlocked, and month-to-date costs
 * beside the cap. Returns `null` for a missing organization.
 */
export function organizationLimitsView(db: Db, organizationId: string, now: Date): Promise<InstallationLimitsView | null> {
  return withOrg(db, organizationId, async (q) => {
    if (!(await q.one("select 1 from organizations where id = $1", [organizationId]))) return null;
    const policy = await q.one<{ enabled: boolean }>("select enabled from outbound_policy where organization_id = $1", [organizationId]);
    return { ...(await organizationLimitsUsage(q)), outboundPolicyEnabled: policy?.enabled ?? false, monthCost: await monthCost(q, now) };
  });
}

export type SetOrganizationLimitsResult = { ok: true; limits: OrganizationLimits } | { ok: false; reason: "not_found" };

/** The maximum value for `maxTrunks` and `maxAgents`, used by both the route and core. */
export const MAX_COUNT_LIMIT = 1_000_000;

/** O teto de `monthlySpendCapCents`, em centavos: o maior `integer` do Postgres, o tipo da coluna. */
export const MAX_SPEND_CAP_CENTS = 2_147_483_647;

const isLimit = (value: unknown, max: number): value is number | null => value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max);
// The three callers use this check: `setOrganizationLimits`, `setDefaultLimits`, and the reader of
// `defaults.limits`.
const isValid = (field: keyof typeof COLUMN_OF, value: unknown): boolean => {
  if (field === "outboundAllowed") return typeof value === "boolean";
  return isLimit(value, field === "monthlySpendCapCents" ? MAX_SPEND_CAP_CENTS : MAX_COUNT_LIMIT);
};
const ruleOf = (field: keyof typeof COLUMN_OF): string =>
  field === "outboundAllowed" ? "true or false" : `a non-negative integer up to ${field === "monthlySpendCapCents" ? MAX_SPEND_CAP_CENTS : MAX_COUNT_LIMIT}, or null`;

/**
 * Writes organization limits under the system role because the organization cannot write the table.
 * Upserts only the fields in `patch` and records `organization_limits_changed` in the installation
 * audit log in the same transaction. Logs the actor and old and new values only for changed fields.
 * Does not write if nothing changed. `null` removes a limit. The route checks the installation
 * role. `outboundAllowed` writes only the lock and keeps the organization's choice in
 * `outbound_policy`.
 */
export async function setOrganizationLimits(db: Db, organizationId: string, patch: OrganizationLimitsPatch, actorAccountId: string, now: Date): Promise<SetOrganizationLimitsResult> {
  const fields = (Object.keys(COLUMN_OF) as (keyof typeof COLUMN_OF)[]).filter((field) => Object.hasOwn(patch, field) && patch[field] !== undefined);
  for (const field of fields) {
    if (!isValid(field, patch[field])) throw new Error(`setOrganizationLimits: ${field} must be ${ruleOf(field)}`);
  }
  return withSystem(db, async (q): Promise<SetOrganizationLimitsResult> => {
    // Uses the same lock as `assertBelowLimit` so simultaneous changes cannot record outdated prior
    // values.
    if (!(await q.one("select 1 as locked from organizations where id = $1 for no key update", [organizationId]))) return { ok: false, reason: "not_found" };
    const current = (await q.one<OrganizationLimits & Record<string, unknown>>(LIMITS_SQL, [organizationId])) ?? { ...NO_LIMITS };
    const changed = fields.filter((field) => current[field] !== patch[field]);
    if (changed.length === 0) return { ok: true, limits: current };
    const columns = changed.map((field) => COLUMN_OF[field]);
    const values = changed.map((field) => patch[field] ?? null);
    await q.exec(
      `insert into organization_limits (organization_id, updated_at, ${columns.join(", ")}) values ($1, $2, ${columns.map((_, i) => `$${i + 3}`).join(", ")})
       on conflict (organization_id) do update set updated_at = excluded.updated_at, ${columns.map((column) => `${column} = excluded.${column}`).join(", ")}`,
      [organizationId, now, ...values],
    );
    const before = Object.fromEntries(changed.map((field) => [COLUMN_OF[field], current[field]]));
    const after = Object.fromEntries(changed.map((field) => [COLUMN_OF[field], patch[field] ?? null]));
    await recordInstallationEvent(q, now, "organization_limits_changed", { actorAccountId, organizationId, payload: { before, after } });
    return { ok: true, limits: { ...current, ...Object.fromEntries(changed.map((field) => [field, patch[field] ?? null])) } };
  });
}

/**
 * Factory defaults for new organizations (R8 design, section 3.5, slice 7d): unlimited with
 * outbound calls locked. Applies until `defaults.limits` is stored.
 */
export const FACTORY_DEFAULT_LIMITS: OrganizationLimits = { monthlySpendCapCents: null, maxTrunks: null, maxAgents: null, outboundAllowed: false };

// A malformed field written by hand does not impose a limit. A wrong type or a value above what the
// `integer` column can store falls back to the default without blocking organization creation.
function readDefaults(value: unknown): OrganizationLimits {
  const stored = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const limits = { ...FACTORY_DEFAULT_LIMITS };
  for (const field of Object.keys(COLUMN_OF) as (keyof typeof COLUMN_OF)[]) {
    if (Object.hasOwn(stored, field) && isValid(field, stored[field])) Object.assign(limits, { [field]: stored[field] });
  }
  return limits;
}

/**
 * Starting limits for new organizations (`defaults.limits` in `installation_settings`). Without the
 * key, use the factory defaults: unlimited with outbound calls locked. `q` must come from
 * `withSystem`.
 */
export async function defaultLimits(q: OrgQuery): Promise<OrganizationLimits> {
  const row = await q.one<{ value: unknown }>("select value from installation_settings where key = $1", [DEFAULT_LIMITS_KEY]);
  return row ? readDefaults(row.value) : { ...FACTORY_DEFAULT_LIMITS };
}

/**
 * `defaultLimits` under the system role for the installation administration route, which does not
 * open that role itself.
 */
export function readDefaultLimits(db: Db): Promise<OrganizationLimits> {
  return withSystem(db, (q) => defaultLimits(q));
}

/** Serialize default changes so concurrent writes cannot record outdated prior values. */
const DEFAULT_LIMITS_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended('deskvoice:defaults.limits', 0))";

/**
 * Under the system role, saves limits for new organizations and records
 * `installation_setting_changed` in the installation audit log in the same transaction. Logs the
 * key, actor, and old and new values of changed fields. Uses the same field rules as
 * `setOrganizationLimits` and skips writing when nothing changed. The key stores all four fields.
 * Applies to organizations created afterward. `addOrganization` copies the default into each new
 * row, so later changes do not affect existing organizations.
 */
export async function setDefaultLimits(db: Db, patch: OrganizationLimitsPatch, actorAccountId: string, now: Date): Promise<OrganizationLimits> {
  const fields = (Object.keys(COLUMN_OF) as (keyof typeof COLUMN_OF)[]).filter((field) => Object.hasOwn(patch, field) && patch[field] !== undefined);
  for (const field of fields) {
    if (!isValid(field, patch[field])) throw new Error(`setDefaultLimits: ${field} must be ${ruleOf(field)}`);
  }
  return withSystem(db, async (q) => {
    await q.exec(DEFAULT_LIMITS_LOCK_SQL);
    const current = await defaultLimits(q);
    const changed = fields.filter((field) => current[field] !== patch[field]);
    if (changed.length === 0) return current;
    const next: OrganizationLimits = { ...current, ...Object.fromEntries(changed.map((field) => [field, patch[field] ?? null])) };
    await q.exec(
      "insert into installation_settings (key, value, updated_at) values ($1, $2, $3) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at",
      [DEFAULT_LIMITS_KEY, next, now],
    );
    const before = Object.fromEntries(changed.map((field) => [COLUMN_OF[field], current[field]]));
    const after = Object.fromEntries(changed.map((field) => [COLUMN_OF[field], next[field]]));
    await recordInstallationEvent(q, now, "installation_setting_changed", { actorAccountId, payload: { key: DEFAULT_LIMITS_KEY, before, after } });
    return next;
  });
}

/**
 * Copies the default limits into the new organization's row (section 3.5). Only
 * `insertNewOrganization` calls this, in the creator's transaction, for `addOrganization` in the
 * panel or `create-owner` in the installer. Organizations created before this flow and the demo
 * bypass this path and keep no limits row, which means unlimited. `q` must come from `withSystem`.
 */
export async function copyDefaultLimits(q: OrgQuery, organizationId: string, now: Date): Promise<OrganizationLimits> {
  const limits = await defaultLimits(q);
  await q.exec(
    `insert into organization_limits (organization_id, updated_at, monthly_spend_cap_cents, max_trunks, max_agents, outbound_allowed)
     values ($1, $2, $3, $4, $5, $6)`,
    [organizationId, now, limits.monthlySpendCapCents, limits.maxTrunks, limits.maxAgents, limits.outboundAllowed],
  );
  return limits;
}
