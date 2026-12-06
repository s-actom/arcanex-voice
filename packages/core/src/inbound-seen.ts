// The panel imports this file too (`@deskvoice/core/inbound-seen`), so it has no database or
// `node:*` dependency. Incoming addresses already use the canonical form from `parseTrunkHost`.

/**
 * Inbound sources for a line (`trunks.inbound_seen`), keyed by canonical address with its last call
 * time and count. Count only calls that enter Stasis.
 */
export type InboundSeen = Record<string, { at: string; calls: number }>;

/** Drop sources unseen for this period. The panel reports only on this period. */
export const INBOUND_SEEN_DAYS = 30;
/** Maximum sources stored for each line. Keep the most recent ones. */
export const INBOUND_SEEN_MAX = 32;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Stored data read without trusting its shape. Drop malformed entries. */
export function inboundSeenOf(value: unknown): InboundSeen {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const seen: InboundSeen = {};
  for (const [address, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === null || typeof entry !== "object") continue;
    const { at, calls } = entry as { at?: unknown; calls?: unknown };
    if (typeof at !== "string" || Number.isNaN(Date.parse(at)) || typeof calls !== "number" || !Number.isInteger(calls) || calls < 1) continue;
    seen[address] = { at, calls };
  }
  return seen;
}

/** Entries from the past 30 days, newest first. */
export function recentInboundSeen(seen: InboundSeen, now: Date): Array<{ address: string; at: string; calls: number }> {
  const since = now.getTime() - INBOUND_SEEN_DAYS * DAY_MS;
  return Object.entries(seen)
    .filter(([, entry]) => Date.parse(entry.at) >= since)
    .map(([address, entry]) => ({ address, ...entry }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.address < b.address ? -1 : 1));
}

/**
 * Counts a call from `address` (B5). Add a new address with one call, or increment the existing
 * count and update its time. Drop addresses unseen for more than 30 days and keep the most recent
 * 32.
 */
export function mergeInboundSeen(seen: InboundSeen, address: string, now: Date): InboundSeen {
  const at = now.toISOString();
  const next: InboundSeen = { ...seen, [address]: { at, calls: (seen[address]?.calls ?? 0) + 1 } };
  return Object.fromEntries(recentInboundSeen(next, now).slice(0, INBOUND_SEEN_MAX).map(({ address: key, ...entry }) => [key, entry]));
}

const V4_MAPPED = 0xffffn << 32n;
const ALL_ONES = (1n << 128n) - 1n;

function v4(text: string): bigint | null {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)?.slice(1).map(Number);
  if (!parts || parts.some((part) => part > 255)) return null;
  return parts.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

/** IPv6 uses hexadecimal only. Its canonical form never has an IPv4 suffix or zone. */
function v6(text: string): bigint | null {
  const halves = text.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const groupsOf = (half: string | undefined): string[] | null => {
    if (half === undefined || half === "") return [];
    const groups = half.split(":");
    return groups.every((group) => /^[0-9a-f]{1,4}$/.test(group)) ? groups : null;
  };
  const before = groupsOf(halves[0]);
  const after = groupsOf(halves[1]);
  if (before === null || after === null) return null;
  const missing = 8 - before.length - after.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...before, ...new Array<string>(halves.length === 1 ? 0 : missing).fill("0"), ...after];
  return groups.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n);
}

/** An address or block as a 128-bit range (IPv4 in `::ffff:0:0/96`), or `null` for invalid input. */
function rangeOf(text: string): { start: bigint; end: bigint } | null {
  const [base = "", length, extra] = text.trim().split("/");
  if (extra !== undefined) return null;
  const four = v4(base);
  const address = four !== null ? V4_MAPPED | four : v6(base);
  if (address === null) return null;
  if (length === undefined) return { start: address, end: address };
  if (!/^\d{1,3}$/.test(length)) return null;
  const prefix = Number(length) + (four !== null ? 96 : 0);
  if (prefix > 128) return null;
  const hostBits = BigInt(128 - prefix);
  const start = (address >> hostBits) << hostBits;
  return { start, end: start | (ALL_ONES >> BigInt(prefix)) };
}

/**
 * Checks if an address matches an entry in `trunks.inbound_allowed` or falls within one of its
 * blocks. Invalid addresses never match.
 */
export function inAllowedList(address: string, allowed: readonly string[]): boolean {
  const ip = rangeOf(address);
  if (ip === null || ip.start !== ip.end) return false;
  return allowed.some((entry) => {
    const range = rangeOf(entry);
    return range !== null && range.start <= ip.start && ip.start <= range.end;
  });
}
