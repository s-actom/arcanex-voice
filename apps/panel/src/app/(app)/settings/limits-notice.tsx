"use client";

import en from "../../../i18n/en/settings";
import es from "../../../i18n/es/settings";
import { fill } from "../../../i18n/locales";
import ptBR from "../../../i18n/pt-BR/settings";
import { useDict, useLocale } from "../../../i18n/provider";
import { useApi } from "../../../ui/api";
import { formatMoney } from "../../../ui/format";
import { Panel } from "../../../ui/kit";

interface OrganizationLimits {
  maxTrunks: number | null;
  maxAgents: number | null;
  /** Monthly spending cap in US cents (7c), alongside current spend from Costs. */
  monthlySpendCapCents: number | null;
  monthCost: { cents: number } | null;
  usage: { trunks: number; agents: number };
}

/**
 * Read-only limits that installation administrators set for this organization (section 3.4 of the R8
 * design). Includes the outbound lock (slice 7b), from `/outbound-policy`, and the monthly spending cap (7c)
 * with current spend. With no limits or lock, hide the notice so existing installations see no change.
 */
export function LimitsNotice() {
  const t = useDict(ptBR, en, es).limits;
  const locale = useLocale();
  const { data } = useApi<OrganizationLimits>("/organization-limits");
  const outbound = useApi<{ lockedByInstallation: boolean }>("/outbound-policy");
  const outboundLocked = outbound.data?.lockedByInstallation === true;
  if (!data || (data.maxTrunks === null && data.maxAgents === null && data.monthlySpendCapCents === null && !outboundLocked)) return null;
  return (
    <Panel title={t.title} description={t.lead}>
      <ul className="grid gap-1">
        {data.maxTrunks === null ? null : <li>{fill(t.trunks, { used: data.usage.trunks, limit: data.maxTrunks })}</li>}
        {data.maxAgents === null ? null : <li>{fill(t.agents, { used: data.usage.agents, limit: data.maxAgents })}</li>}
        {outboundLocked ? <li>{t.outboundLocked}</li> : null}
        {data.monthlySpendCapCents === null ? null : (
          <li>{fill(t.spendCap, { spent: formatMoney(data.monthCost?.cents ?? 0, locale), cap: formatMoney(data.monthlySpendCapCents, locale) })}</li>
        )}
      </ul>
    </Panel>
  );
}
