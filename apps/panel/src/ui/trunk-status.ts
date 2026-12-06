import { inboundFilterOn } from "@deskvoice/core/inbound-filter";
import { inAllowedList, inboundSeenOf, recentInboundSeen } from "@deskvoice/core/inbound-seen";
import type { Trunk } from "./types";

/**
 * Display the last stored reason for a line failure without starting a test. When voice omits the line from
 * its configuration, it remains "Com falha" and the reason explains what to fix.
 */
export function trunkFailure(trunk: Pick<Trunk, "status" | "lastError"> | null): string | null {
  if (trunk === null || (trunk.status !== "fail" && trunk.status !== "warn")) return null;
  return trunk.lastError || null;
}

/**
 * Prefix of the reason for a line omitted from the voice configuration (`LEFT_OUT` in
 * `apps/voice/src/trunks.ts`, which must stay in sync). Only this line accepts no calls.
 */
const LEFT_OUT = "This line was left out of the telephony configuration";

/**
 * The line is configured in the switch without an inbound filter (R14, contract 8). The calculated allowlist
 * is empty, which only happens when the hostname in `host` has never resolved. The line can be "Com falha"
 * for another reason, such as an unresponsive provider, and still accept calls. This does not apply before
 * initial configuration (`unverified`) or when the line was omitted.
 */
export function filterOff(trunk: Pick<Trunk, "status" | "lastError" | "inboundAllowed">, hostIsName: boolean): boolean {
  if (!hostIsName || (trunk.inboundAllowed ?? []).length > 0) return false;
  if (trunk.status !== "warn" && trunk.status !== "fail" && trunk.status !== "ok") return false;
  return !(trunk.lastError ?? "").startsWith(LEFT_OUT);
}

/** This code selects the line dictionary keys for the "Aceita ligações de" section. */
export interface AllowedView {
  /** Label before the list, describing what the switch accepts now or what it would accept with the filter enabled. */
  label: "allowed" | "allowedIfOn";
  /** Address list, or its replacement message when empty. */
  value: "list" | "allowedAny" | "allowedEmpty" | "allowedNone";
  /** Whether to tell the operator that the switch rejects other addresses. */
  others: boolean;
  /** Bold warning for a registration trunk with inbound filtering turned off. */
  warning: null | "filterSwitchedOff" | "filterSwitchedOffEmpty" | "filterSwitchedOffPending";
}

/**
 * Show one accurate description of what the switch does in each line state (R14). A IP trunk always filters
 * and uses only the first three states below. If the list is empty, `filterOff` distinguishes a configured
 * line with an unresolved hostname, which accepts all addresses, from an omitted line, which accepts no
 * calls.
 *
 * Filter on, list has addresses: show the allowed list and the other-address message. Filter on, empty list,
 * configured: show allowedEmpty as allowed. Filter on, empty list, omitted: show allowedNone as allowed.
 * None of these states shows a warning.
 *
 * Filter off, list has addresses: show allowedIfOn with the list and warn using filterSwitchedOff. Filter
 * off, empty list, configured: show allowedAny as allowed and warn using filterSwitchedOffEmpty. Filter off,
 * empty list, omitted: show allowedNone as allowed and warn using filterSwitchedOffPending.
 */
export function allowedView(trunk: Pick<Trunk, "authMode" | "inboundFilter" | "status" | "lastError" | "inboundAllowed">, hostIsName: boolean): AllowedView {
  const on = inboundFilterOn(trunk);
  if ((trunk.inboundAllowed ?? []).length > 0) {
    return on ? { label: "allowed", value: "list", others: true, warning: null } : { label: "allowedIfOn", value: "list", others: false, warning: "filterSwitchedOff" };
  }
  const inServer = filterOff(trunk, hostIsName);
  if (on) return { label: "allowed", value: inServer ? "allowedEmpty" : "allowedNone", others: false, warning: null };
  return inServer ? { label: "allowed", value: "allowedAny", others: false, warning: "filterSwitchedOffEmpty" } : { label: "allowed", value: "allowedNone", others: false, warning: "filterSwitchedOffPending" };
}

/** The "Ligações recebidas nos últimos 30 dias, por endereço" section for registration trunks. */
export interface SeenView {
  /** List calls from newest to oldest and mark whether each address is on the filter list. */
  rows: Array<{ address: string; calls: number; at: string; inList: boolean }>;
  /** Only show the conclusion with filtering off and a nonempty address list. */
  conclusion: null | { kind: "seenAllInList" } | { kind: "seenSomeOutside"; addresses: string[] } | { kind: "seenNone" };
}

/**
 * Compare the registration trunk's incoming calls over the past 30 days with the filter's hypothetical
 * allowlist (`inboundAllowed`). Only show the conclusion with filtering off and a nonempty list. With an
 * empty list and an unresolved name, the warning already applies. With filtering on, the switch already
 * rejects outsiders. Do not put an address in any conclusion.
 *
 * When filtering is off with a nonempty list, show seenAllInList if at least 1 calls all came from listed
 * addresses, seenSomeOutside if any came from outside, or seenNone if there were no calls.
 */
export function seenView(trunk: Pick<Trunk, "authMode" | "inboundFilter" | "inboundAllowed" | "inboundSeen">, now: Date): SeenView | null {
  if (trunk.authMode !== "register") return null;
  const allowed = trunk.inboundAllowed ?? [];
  const rows = recentInboundSeen(inboundSeenOf(trunk.inboundSeen), now).map((entry) => ({ ...entry, inList: inAllowedList(entry.address, allowed) }));
  if (inboundFilterOn(trunk) || allowed.length === 0) return { rows, conclusion: null };
  if (rows.length === 0) return { rows, conclusion: { kind: "seenNone" } };
  const outside = rows.filter((row) => !row.inList).map((row) => row.address);
  return { rows, conclusion: outside.length === 0 ? { kind: "seenAllInList" } : { kind: "seenSomeOutside", addresses: outside } };
}
