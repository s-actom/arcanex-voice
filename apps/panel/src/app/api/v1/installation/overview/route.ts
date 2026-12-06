import { callCount, costTotal, listOrganizations, organizationDays, organizationLimits, organizationQueue, withOrg } from "@deskvoice/core";
import { ApiError } from "../../../../../server/context";
import { centsOf } from "../../../../../server/costs";
import { readEngineKeys } from "../../../../../server/engine-key";
import { engineLine, trunkLine, type HealthCheck } from "../../../../../server/health";
import { organizationTrunks, voiceHealthSchema, voiceRequest, type VoiceHealth } from "../../../../../server/voice";
import { handleInstallation } from "../handle";

/** The engine covered in this slice may have its own key, no key, or a key whose latest test failed. */
export type OverviewEngine = "own_key" | "no_key" | "key_failed";

/**
 * Installation overview (section 3.7 of the R8 design). Show one row per organization with the figures from
 * its own panel. Only the organization list is read across organizations. Each figure comes from the
 * organization's own `withOrg` and uses the same functions as its panel: `costTotal` for cost (Costs),
 * `organizationTrunks` and `trunkLine` for line, and `readEngineKeys` and `engineLine` for engine (Health).
 * The monthly cap (slice 7c) comes from `organization_limits` and is compared with the same monthly spend.
 * The installation key (8) is outside this slice.
 *
 * Lines have three states: `connected` (`ok`), `attention` (`warn`, meaning loaded without verification or
 * an address set that needs attention), and `down` (only `fail`). A line with a warning is still up.
 *
 * Call the voice process once per request. If it does not respond, `trunk` is null for every organization
 * and the panel reports an unavailable voice process, never "0 caídas".
 */
export const GET = handleInstallation({ support: false }, async ({ deps }) => {
  const now = deps.clock.now();
  let voice: VoiceHealth | null = null;
  try {
    voice = await voiceRequest(deps, "GET", "/health", voiceHealthSchema);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
  }
  const organizations = [];
  // Run in series with one short transaction per organization.
  for (const organization of await listOrganizations(deps.db)) {
    organizations.push(
      await withOrg(deps.db, organization.id, async (q) => {
        const days = await organizationDays(q, now);
        const month = { from: days.monthStart, to: days.today };
        const cost = await costTotal(q, month);
        const last30 = { from: days.last30From, to: days.today };
        const trunks = voice ? await organizationTrunks(q, voice) : null;
        const engine = engineLine(await readEngineKeys(q));
        return {
          id: organization.id,
          name: organization.name,
          suspendedAt: organization.suspendedAt,
          calls: { ...last30, count: await callCount(q, last30) },
          cost: { ...month, cents: centsOf(cost.microcents), unmeasuredCount: cost.unmeasuredCount, estimatedCount: cost.estimatedCount },
          spendCapCents: (await organizationLimits(q)).monthlySpendCapCents,
          trunk: trunks && {
            connected: trunks.trunks.filter((line) => line.status === "ok").length,
            attention: trunks.trunks.filter((line) => line.status === "warn").length,
            down: trunks.trunks.filter((line) => line.status === "fail").length,
            check: trunkLine(trunks),
          },
          engine: { state: engineState(engine), check: engine },
          queue: await organizationQueue(q, now),
        };
      }),
    );
  }
  return { voiceAnswered: voice !== null, organizations };
});

function engineState(line: HealthCheck): OverviewEngine {
  if (line.reason === "engine_none") return "no_key";
  return line.status === "fail" ? "key_failed" : "own_key";
}
