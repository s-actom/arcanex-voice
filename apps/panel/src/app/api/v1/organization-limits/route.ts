import { monthCost, organizationLimitsUsage } from "@deskvoice/core";
import { handle } from "../../../../server/context";
import { centsOf } from "../../../../server/costs";

/**
 * Read the limits set for this organization by the installation admin (section 3.4 of R8). The organization
 * cannot write to `organization_limits`. The installation area (`/installation/organizations/[id]/limits`)
 * applies changes. Unset limits come back null. When a monthly cap exists, include spend to date
 * (`monthCost`, the same total used by Costs and the cap).
 */
export const GET = handle({}, async ({ q, deps }) => {
  const view = await organizationLimitsUsage(q);
  const cap = view.limits.monthlySpendCapCents;
  const month = cap === null ? null : await monthCost(q, deps.clock.now());
  return {
    maxTrunks: view.limits.maxTrunks,
    maxAgents: view.limits.maxAgents,
    monthlySpendCapCents: cap,
    monthCost: month && { from: month.from, to: month.to, cents: centsOf(month.microcents), unmeasuredCount: month.unmeasuredCount, estimatedCount: month.estimatedCount },
    usage: view.usage,
  };
});
