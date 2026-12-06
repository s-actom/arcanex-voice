import type { OrgQuery } from "./types";

/**
 * Organization time zone, also used for the outbound calling window (`outbound_policy.timezone`),
 * as a single-row table (`z.zone`) to join into the query. It determines the date of each cost.
 */
const ORGANIZATION_ZONE = "(select coalesce((select timezone from outbound_policy), 'America/Sao_Paulo') as zone)";

export interface DayRange {
  /** `YYYY-MM-DD` in the organization's time zone. */
  from: string;
  /** Inclusive `YYYY-MM-DD` in the organization's time zone. */
  to: string;
}

export interface CostTotal {
  /** Sum `usage_ledger.cost_microcents`. The `cost_cents` view rounds each row. */
  microcents: number;
  /**
   * Ledger rows without measured costs. A zero in those rows does not mean free. The panel marks
   * them "not measured".
   */
  unmeasuredCount: number;
  /**
   * Estimated costs contribute a conservative upper estimate to the total. The panel marks totals
   * that include an estimate.
   */
  estimatedCount: number;
}

/**
 * Costs for a period in the transaction's organization (R8 design, section 3.4). The Costs view
 * (`system/costs`), installation overview, and monthly cap use one total. Assign each ledger row a
 * date in the organization's time zone. The local date filter determines membership. The range on
 * `l.at` adds one day of slack on either side of the period and explicitly uses UTC so the Postgres
 * session time zone has no effect. Every actual time zone is between −12 h and +14 h. The range
 * excludes impossible matches and lets `usage_ledger_org_at_idx` scan the relevant period without
 * reading the whole ledger.
 */
export async function costTotal(q: OrgQuery, range: DayRange): Promise<CostTotal> {
  const row = await q.one<{ microcents: string; unmeasured: number; estimated: number }>(
    `select coalesce(sum(l.cost_microcents), 0)::text as microcents,
            count(*) filter (where not l.cost_measured)::int as unmeasured,
            count(*) filter (where l.cost_estimated)::int as estimated
       from usage_ledger l cross join ${ORGANIZATION_ZONE} z
      where (l.at at time zone z.zone)::date between $1::date and $2::date
        and l.at >= ($1::date - 1)::timestamp at time zone 'UTC'
        and l.at < ($2::date + 2)::timestamp at time zone 'UTC'`,
    [range.from, range.to],
  );
  return { microcents: Number(row?.microcents ?? 0), unmeasuredCount: row?.unmeasured ?? 0, estimatedCount: row?.estimated ?? 0 };
}

/**
 * Dates for the transaction's organization at `now`, in its time zone: today, day 1 of the current
 * month, and the start of the 30-day window including today, matching the default Costs view.
 */
export async function organizationDays(q: OrgQuery, now: Date): Promise<{ today: string; monthStart: string; last30From: string }> {
  const row = await q.one<{ today: string; month: string; since: string }>(
    `select to_char(d, 'YYYY-MM-DD') as today, to_char(d - (extract(day from d)::int - 1), 'YYYY-MM-DD') as month, to_char(d - 29, 'YYYY-MM-DD') as since
       from (select ($1::timestamptz at time zone z.zone)::date as d from ${ORGANIZATION_ZONE} z) t`,
    [now],
  );
  if (!row) throw new Error("organizationDays: no row");
  return { today: row.today, monthStart: row.month, last30From: row.since };
}

/** Number of calls in the transaction's organization that started in the period, by local date. */
export async function callCount(q: OrgQuery, range: DayRange): Promise<number> {
  const row = await q.one<{ count: number }>(
    `select count(*)::int as count from calls c cross join ${ORGANIZATION_ZONE} z
      where (c.started_at at time zone z.zone)::date between $1::date and $2::date`,
    [range.from, range.to],
  );
  return row?.count ?? 0;
}
