"use client";

import en from "../../../i18n/en/costs";
import es from "../../../i18n/es/costs";
import ptBR from "../../../i18n/pt-BR/costs";
import { useDict, useLocale } from "../../../i18n/provider";
import { formatMoney } from "../../../ui/format";
import { Badge } from "../../../ui/kit";
import { amountMarks } from "./amount";

/**
 * A ledger amount shared by Costs, call details, and the Calls list. With unmeasured entries, zero may still
 * have cost. If none are measured, show only "não medido". If part is measured, show the amount with a
 * partial-cost marker. Mark any estimate with "inclui estimativa", including "não medido".
 */
export function Amount({ cents, unmeasuredCount, estimatedCount }: { cents: number; unmeasuredCount: number; estimatedCount: number }) {
  const t = useDict(ptBR, en, es);
  const locale = useLocale();
  const { shown, estimated } = amountMarks(cents, unmeasuredCount, estimatedCount);
  const estimate = estimated ? (
    <>
      {" "}
      <Badge tone="warn">{t.includesEstimate}</Badge>
    </>
  ) : null;
  if (shown === "unmeasured") {
    return (
      <>
        <Badge tone="warn">{t.unmeasured}</Badge>
        {estimate}
      </>
    );
  }
  return (
    <>
      {formatMoney(cents, locale)}
      {shown === "money-and-unmeasured" ? (
        <>
          {" "}
          <Badge tone="warn">{t.unmeasuredPart}</Badge>
        </>
      ) : null}
      {estimate}
    </>
  );
}
