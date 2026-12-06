/**
 * Display ledger amounts that may contain unmeasured entries, such as unpriced models or usage that could
 * not be measured. A zero value on such an entry does not imply free usage. Show only "não medido" when no
 * cost was measured, without a "R$ 0,00" amount. When some cost was measured, show the amount with a
 * partial-cost marker.
 */
export type AmountShown = "money" | "unmeasured" | "money-and-unmeasured";

export const amountShown = (cents: number, unmeasured: boolean): AmountShown => (!unmeasured ? "money" : cents === 0 ? "unmeasured" : "money-and-unmeasured");

/**
 * The marks beside each ledger sum use counts from the API. Estimation (`cost_estimated`, since slice 7a) is
 * independent of unmeasured cost. The estimated amount is included and overstates actual cost, and marker
 * "inclui estimativa" appears alongside the `amountShown` output without replacing "não medido".
 */
export interface AmountMarks {
  shown: AmountShown;
  estimated: boolean;
}

export const amountMarks = (cents: number, unmeasuredCount: number, estimatedCount: number): AmountMarks => ({
  shown: amountShown(cents, unmeasuredCount > 0),
  estimated: estimatedCount > 0,
});
