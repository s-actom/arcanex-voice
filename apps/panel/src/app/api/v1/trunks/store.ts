import { recordTrunkOverlap, trunkOverlapWarning, type TrunkCandidate } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, type ServerDeps, type Session } from "../../../../server/context";
import { createRateLimiter } from "../../../../server/rate-limit";
import { inboundAddressProblem } from "../../../../server/trunk-host";
import { anything, voiceRequest } from "../../../../server/voice";

const applyAnswer = z.object({ applied: z.boolean(), detail: z.string() });

/**
 * An outbound destination is supported only on a trunk identified by IP. A registration trunk calls out
 * through the registration server. Reject invalid combinations at save time so a saved line is not silently
 * left out of the config. Extra inbound addresses work in both modes and allow carriers with separate
 * registration and delivery servers to deliver to a registration trunk (R14).
 */
export function requireIpModeForAddresses(authMode: string, outboundHost: string | null): void {
  if (authMode !== "ip" && outboundHost !== null) {
    throw new ApiError(400, "validation_error", "An outbound address belongs to a line recognized by IP; with registration the calls go out to the server the line registers with.");
  }
}

/**
 * Extra inbound addresses must be numeric in either mode (decision 0007), while the outbound address accepts
 * hostnames. A IP trunk also requires a numeric server address. Reject overly broad blocks. Name the field
 * in the error without echoing its value.
 */
export function requireNumericInbound(authMode: string, host: string, matchExtra: readonly string[]): void {
  const where = authMode === "ip" ? "In a line recognized by IP" : "In a line that registers";
  for (const [index, value] of [host, ...matchExtra].entries()) {
    // Registration trunks accept a server hostname. Apply the numeric rule only to extra addresses.
    if (index === 0 && authMode !== "ip") continue;
    const problem = inboundAddressProblem(value);
    if (problem === null) continue;
    const field = index === 0 ? "the provider server address" : `the other inbound address ${index}`;
    if (problem === "name") throw new ApiError(400, "trunk_inbound_name", `${where}, ${field} must be an IP or an address block, not a name.`);
    throw new ApiError(400, "trunk_block_too_wide", `${where}, ${field} is a block wider than /16 (IPv4) or /32 (IPv6).`);
  }
}

/**
 * Number of range checks allowed per organization each minute. Every check uses an attempt whether it
 * returns yes or no. Store the count in memory like the sign-in limit (`rate-limit.ts`).
 */
export const TRUNK_OVERLAP_CHECKS_PER_MINUTE = 10;
export const trunkOverlapLimiter = createRateLimiter(TRUNK_OVERLAP_CHECKS_PER_MINUTE, 60 * 1000);

/**
 * Daily range check threshold above which an organization appears in the installation audit log
 * (`trunk_overlap_many_checks`). Normal line setup needs only a few checks per day. The audit copy includes
 * the number in all three languages.
 */
export const TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT = 20;

/**
 * Daily range checks allowed per organization (UTC), in addition to the per-minute limit. Each save that
 * checks the range uses one attempt regardless of the answer. After the limit, return 429 until the next
 * day.
 */
export const TRUNK_OVERLAP_CHECKS_PER_DAY = 60;

/**
 * How many checks each organization has made today (UTC), including yes and no answers with or without
 * confirmation. Store them in memory like the per-minute limit, so restarting the panel resets them. Use one
 * key per organization and replace it when the day changes.
 */
export function createDailyCounter() {
  const counts = new Map<string, { day: string; count: number }>();
  const today = (key: string, now: Date): number => {
    const current = counts.get(key);
    return current?.day === now.toISOString().slice(0, 10) ? current.count : 0;
  };
  return {
    /** Add 1 to today's count for `key` and return the new count. */
    add(key: string, now: Date): number {
      const count = today(key, now) + 1;
      counts.set(key, { day: now.toISOString().slice(0, 10), count });
      return count;
    },
    /** Read the `key` daily count without incrementing it. */
    count(key: string, now: Date): number {
      return today(key, now);
    },
    clear(): void {
      counts.clear();
    },
  };
}
export const trunkOverlapDailyChecks = createDailyCounter();

/**
 * Check for a range overlap before saving (R8, slice 10). If the line would take an active IP trunk offline
 * in any organization, stop and ask for confirmation. The response reveals only that a line exists, with no
 * identity, organization, or address. A confirmation permits the save but still runs the check. The route
 * cannot assume this request field was supplied after seeing the warning. Check every creation. Check edits
 * when a line joins the group or its address, extra addresses, or mode change while it is in the group
 * (`trunkEntersGroups`).
 *
 * Every check, with or without confirmation, uses one attempt from the organization's per-minute and daily
 * limits (`TRUNK_OVERLAP_CHECKS_PER_DAY`). If either limit is reached, return 429 without checking or
 * saving. Write the installation audit entries outside the line transaction. The first check that exceeds
 * `TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT` that day writes `trunk_overlap_many_checks` once, regardless of the
 * result. A "não" response does not write another entry. A refusal writes `trunk_overlap_refused`, which
 * persists even with response 409. A confirmation that takes a line offline writes `trunk_overlap_confirmed`
 * before saving. Run this check after any other refusal because the event states that saving proceeded.
 */
export async function requireOverlapConfirmed(
  deps: ServerDeps,
  organizationId: string,
  session: Session,
  candidate: TrunkCandidate,
  confirmed: boolean | undefined,
): Promise<void> {
  const now = deps.clock.now();
  if (!trunkOverlapLimiter.take(organizationId, now)) {
    throw new ApiError(429, "too_many_attempts", "Too many attempts. Wait a minute and try again.");
  }
  // The daily count lives in memory. Restarting the panel resets it by design.
  if (trunkOverlapDailyChecks.count(organizationId, now) >= TRUNK_OVERLAP_CHECKS_PER_DAY) {
    throw new ApiError(429, "trunk_overlap_daily_limit", `This organization reached the limit of ${TRUNK_OVERLAP_CHECKS_PER_DAY} line range checks in the day (UTC). Try again the next day.`);
  }
  if (trunkOverlapDailyChecks.add(organizationId, now) === TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT + 1) {
    await recordTrunkOverlap(deps.db, now, "trunk_overlap_many_checks", organizationId, session.userId);
  }
  if (!(await trunkOverlapWarning(deps.db, deps.secretKey, organizationId, candidate)).stops) return;
  if (confirmed === true) {
    await recordTrunkOverlap(deps.db, now, "trunk_overlap_confirmed", organizationId, session.userId);
    return;
  }
  await recordTrunkOverlap(deps.db, now, "trunk_overlap_refused", organizationId, session.userId);
  throw new ApiError(
    409,
    "trunk_overlap_unconfirmed",
    "Another organization of this installation has a line in a range that overlaps this one. If you save, the lines recognized by IP of both stop receiving calls until one of them changes its address.",
  );
}

/**
 * Ask the voice process to regenerate the Asterisk configuration from the database. If it does not respond,
 * still save the line and tell the panel it needs to be applied.
 *
 * Voice also returns 200 when Asterisk did not load the lines. Read the body to check. An unreadable
 * response is "não aplicado" and cannot indicate success.
 */
export async function applyTrunks(deps: ServerDeps, organizationId: string): Promise<{ applied: boolean; detail: string }> {
  try {
    const answer = applyAnswer.safeParse(await voiceRequest(deps, "POST", "/trunks/apply", anything, { organizationId }));
    if (!answer.success) return { applied: false, detail: "The voice process answered in a format the panel does not understand, so the lines were not confirmed." };
    return { applied: answer.data.applied, detail: answer.data.detail };
  } catch (error) {
    if (error instanceof ApiError) return { applied: false, detail: error.message };
    throw error;
  }
}
