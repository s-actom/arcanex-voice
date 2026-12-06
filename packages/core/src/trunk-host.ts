import { isIPv6 } from "node:net";

/**
 * Trunk host parsed for reliable comparison. Asterisk matches an inbound call (`identify`) by its
 * source address. Never emit a hostname as `identify` because it resolves to changing addresses
 * that cannot be compared. Canonicalize IP addresses before comparing and writing them so alternate
 * spellings are equivalent in both places. Represent each address in 128-bit space (IPv4 in
 * `::ffff:0:0/96`). A CIDR block overlaps any range it contains or any range that contains it.
 */
export type TrunkHost =
  | { kind: "name"; uri: string }
  | {
      kind: "address";
      /**
       * Text after `sip:`, including port and IPv6 brackets. A block returns `null` because it
       * cannot be a destination.
       */
      uri: string | null;
      /** Canonical address or block for `identify` rule `match` and for comparisons. */
      match: string;
      start: bigint;
      end: bigint;
    };

const V4_MAPPED = 0xffffn << 32n;
const ALL_ONES = (1n << 128n) - 1n;
// Hostname labels. The last label starts with a letter to exclude forms a resolver would interpret
// as a number, such as "1.2.3" or "0x7f.0.0.1".
const NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOTTED = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Decimal IPv4 with optional leading zeros. Write the unambiguous canonical form without leading
 * zeros.
 */
function parseV4(text: string): bigint | null {
  const parts = DOTTED.exec(text)?.slice(1).map(Number);
  if (!parts || parts.some((part) => part > 255)) return null;
  return parts.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function parseV6(text: string): bigint | null {
  if (!isIPv6(text) || text.includes("%")) return null;
  let address = text.toLowerCase();
  const tail = address.slice(address.lastIndexOf(":") + 1);
  if (tail.includes(".")) {
    const v4 = parseV4(tail);
    if (v4 === null) return null;
    address = `${address.slice(0, address.lastIndexOf(":") + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const [head = "", rest] = address.split("::");
  const before = head === "" ? [] : head.split(":");
  const after = rest === undefined || rest === "" ? [] : rest.split(":");
  const groups = rest === undefined ? before : [...before, ...new Array<string>(8 - before.length - after.length).fill("0"), ...after];
  if (groups.length !== 8) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n);
}

/** Address in 128-bit space. IPv4 and IPv4-mapped IPv6 occupy the same space. */
function parseAddress(text: string): bigint | null {
  const v4 = parseV4(text);
  return v4 !== null ? V4_MAPPED | v4 : parseV6(text);
}

const isV4 = (value: bigint): boolean => value >> 32n === 0xffffn;

function formatAddress(value: bigint, asV6 = false): string {
  if (isV4(value) && !asV6) return [24n, 16n, 8n, 0n].map((shift) => ((value >> shift) & 0xffn).toString()).join(".");
  const groups = Array.from({ length: 8 }, (_, index) => ((value >> BigInt(112 - index * 16)) & 0xffffn).toString(16));
  // Compressed form: replace the longest run of two or more zero groups with "::".
  let best = { at: -1, length: 1 };
  for (let at = 0; at < 8; at++) {
    let length = 0;
    while (groups[at + length] === "0") length += 1;
    if (length > best.length) best = { at, length };
  }
  if (best.at < 0) return groups.join(":");
  return `${groups.slice(0, best.at).join(":")}::${groups.slice(best.at + best.length).join(":")}`;
}

function parsePort(text: string): string | null {
  return /^\d{1,5}$/.test(text) && Number(text) >= 1 && Number(text) <= 65535 ? String(Number(text)) : null;
}

/** Parses a trunk host. Returns `null` unless it is a valid hostname, IP address, or CIDR block. */
export function parseTrunkHost(input: string): TrunkHost | null {
  const text = input.trim().toLowerCase().replace(/\.$/, "");

  const slash = text.indexOf("/");
  if (slash >= 0) {
    const base = parseAddress(text.slice(0, slash));
    const length = text.slice(slash + 1);
    if (base === null || !/^\d{1,3}$/.test(length)) return null;
    // The prefix length follows the input notation. IPv4 /24 means 96 + 24 bits in 128-bit space.
    const prefix = Number(length) + (parseV4(text.slice(0, slash)) !== null ? 96 : 0);
    if (prefix > 128) return null;
    const hostBits = BigInt(128 - prefix);
    const start = (base >> hostBits) << hostBits;
    const end = start | (ALL_ONES >> BigInt(prefix));
    if (start === end) return { kind: "address", uri: isV4(start) ? formatAddress(start) : `[${formatAddress(start)}]`, match: formatAddress(start), start, end };
    // Format blocks within the IPv4 space as IPv4. Format other blocks as IPv6.
    const match = isV4(start) && prefix >= 96 ? `${formatAddress(start)}/${prefix - 96}` : `${formatAddress(start, true)}/${prefix}`;
    return { kind: "address", uri: null, match, start, end };
  }

  // Formas: `[v6]`, `[v6]:porta`, `v6`, `v4`, `v4:porta`, `nome`, `nome:porta`.
  let host = text;
  let port: string | null = null;
  const bracketed = /^\[([^\]]+)\](?::(.+))?$/.exec(text);
  if (bracketed) {
    host = bracketed[1] ?? "";
    if (bracketed[2] !== undefined && (port = parsePort(bracketed[2])) === null) return null;
    if (parseV6(host) === null) return null;
  } else if (!isIPv6(text) && text.includes(":")) {
    host = text.slice(0, text.lastIndexOf(":"));
    if ((port = parsePort(text.slice(text.lastIndexOf(":") + 1))) === null) return null;
  }
  const suffix = port === null ? "" : `:${port}`;

  const address = parseAddress(host);
  if (address !== null) {
    const canonical = formatAddress(address);
    return { kind: "address", uri: `${isV4(address) ? canonical : `[${canonical}]`}${suffix}`, match: canonical, start: address, end: address };
  }
  return NAME.test(host) ? { kind: "name", uri: `${host}${suffix}` } : null;
}

/** Two addresses or blocks overlap if one contains the other or they are identical. */
export const hostsOverlap = (a: TrunkHost, b: TrunkHost): boolean => a.kind === "address" && b.kind === "address" && a.start <= b.end && b.start <= a.end;

const V4_SPACE_END = V4_MAPPED | 0xffffffffn;

/**
 * IP identification rejects prefixes broader than /16 for IPv4 or /32 for IPv6. Check in 128-bit
 * space so blocks written as IPv6 that reach the IPv4 space, such as `::ffff:0:0/96` or `::/64`,
 * use the IPv4 minimum.
 */
export function isBlockTooWide(host: TrunkHost): boolean {
  if (host.kind !== "address") return false;
  const size = host.end - host.start + 1n;
  if (size > 1n << 96n) return true;
  return size > 1n << 16n && host.start <= V4_SPACE_END && V4_MAPPED <= host.end;
}
