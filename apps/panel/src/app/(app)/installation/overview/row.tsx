import type { ReactNode } from "react";
import { fill } from "../../../../i18n/locales";
import { useLocale } from "../../../../i18n/provider";
import type { InstallationDictionary } from "../../../../i18n/en/installation";
import { formatMoney } from "../../../../ui/format";
import { Badge } from "../../../../ui/kit";
import { Amount } from "../../costs/amount-view";

type Status = "ok" | "warn" | "fail";
export interface OverviewRowView {
  id: string;
  name: string;
  suspendedAt: string | null;
  calls: { count: number };
  cost: { cents: number; unmeasuredCount: number; estimatedCount: number };
  /** Monthly spending cap in US cents (slice 7c). `null` means uncapped. */
  spendCapCents: number | null;
  trunk: { connected: number; attention: number; down: number; check: { status: Status } } | null;
  engine: { state: "own_key" | "no_key" | "key_failed"; check: { status: Status } };
  queue: { late: number; failedLast24h: number };
}

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-[0.87rem] text-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * Render an organization overview row from the route data and dictionary without fetching. Phone Line and
 * Engine use the organization's Health colors (`check.status`), with the Engine text based on key status.
 */
export function OverviewRow({ row, t }: { row: OverviewRowView; t: InstallationDictionary["overview"] }) {
  const locale = useLocale();
  return (
    <li className="grid gap-2 border-b border-line py-3 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="font-bold">{row.name}</span>
        {row.suspendedAt ? <Badge tone="warn">{t.suspended}</Badge> : <Badge tone="ok">{t.active}</Badge>}
      </div>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-3">
        <Cell label={t.calls}>{row.calls.count}</Cell>
        <Cell label={t.cost}>
          <Amount cents={row.cost.cents} unmeasuredCount={row.cost.unmeasuredCount} estimatedCount={row.cost.estimatedCount} />
        </Cell>
        <Cell label={t.spendCap}>
          {row.spendCapCents === null ? (
            <span className="text-muted">{t.spendCapNone}</span>
          ) : (
            fill(t.spendCapOf, { spent: formatMoney(row.cost.cents, locale), cap: formatMoney(row.spendCapCents, locale) })
          )}
        </Cell>
        <Cell label={t.trunk}>
          {row.trunk === null ? (
            <Badge tone="warn">{t.voiceDown}</Badge>
          ) : row.trunk.connected + row.trunk.attention + row.trunk.down === 0 ? (
            <span className="text-muted">{t.trunkNone}</span>
          ) : (
            <Badge tone={row.trunk.check.status}>
              {fill(t.trunkCounts, { connected: row.trunk.connected, down: row.trunk.down })}
              {row.trunk.attention > 0 ? fill(t.trunkAttention, { attention: row.trunk.attention }) : null}
            </Badge>
          )}
        </Cell>
        <Cell label={t.engine}>
          <Badge tone={row.engine.check.status}>{t.engineStates[row.engine.state]}</Badge>
        </Cell>
        <Cell label={t.queue}>
          <span className={row.queue.late + row.queue.failedLast24h > 0 ? "text-warn" : undefined}>{fill(t.queueCounts, { late: row.queue.late, failed: row.queue.failedLast24h })}</span>
        </Cell>
      </dl>
    </li>
  );
}
