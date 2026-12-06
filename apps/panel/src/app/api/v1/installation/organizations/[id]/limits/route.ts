import { organizationLimitsView, setOrganizationLimits } from "@deskvoice/core";
import { notFound } from "../../../../../../../server/context";
import { centsOf } from "../../../../../../../server/costs";
import { limitsBody } from "../../../../../../../server/limits";
import { handleInstallation } from "../../../handle";

/**
 * Organization limits (section 3.4 of the R8 design, slices 7a, 7b, and 7c): number of phone lines and
 * agents, outbound call access, and monthly spending cap. Installation admins only, outside support
 * sessions. The organization can read its own limits in Settings (`/settings/limits`).
 */

/**
 * Return limits and usage, the organization's outbound preference (`outboundPolicyEnabled`), and its
 * month-to-date spend (`monthCost`). The preference tells the panel what happens when the lock lifts. The
 * spend is the same total used by the Costs page and cap and is shown alongside the cap.
 */
export const GET = handleInstallation({ support: false }, async ({ params, deps }) => {
  const view = await organizationLimitsView(deps.db, params.id ?? "", deps.clock.now());
  if (!view) throw notFound();
  const { from, to, microcents, unmeasuredCount, estimatedCount } = view.monthCost;
  return {
    maxTrunks: view.limits.maxTrunks,
    maxAgents: view.limits.maxAgents,
    outboundAllowed: view.limits.outboundAllowed,
    monthlySpendCapCents: view.limits.monthlySpendCapCents,
    outboundPolicyEnabled: view.outboundPolicyEnabled,
    usage: view.usage,
    monthCost: { from, to, cents: centsOf(microcents), unmeasuredCount, estimatedCount },
  };
});

/**
 * Save the limits and record `organization_limits_changed` in the installation audit log. The outbound lock
 * does not write to `outbound_policy`, leaving the organization's preference intact.
 */
export const PUT = handleInstallation({ support: false, body: limitsBody }, async ({ body, params, accountId, deps }) => {
  const result = await setOrganizationLimits(deps.db, params.id ?? "", body, accountId, deps.clock.now());
  if (!result.ok) throw notFound();
  return { maxTrunks: result.limits.maxTrunks, maxAgents: result.limits.maxAgents, outboundAllowed: result.limits.outboundAllowed, monthlySpendCapCents: result.limits.monthlySpendCapCents };
});
