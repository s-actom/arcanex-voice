import { BlockList, isIP } from "node:net";

const NAME_OR_IPV4 = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?(?::\d{1,5})?$/;
const BRACKETED_IPV6 = /^\[([0-9a-fA-F:.]+)\](?::\d{1,5})?$/;
const CIDR = /^([0-9a-fA-F:.]+)\/(\d{1,3})$/;

/**
 * Provider addresses go into generated Asterisk configuration, so allow only what can be used: hostname or
 * IPv4 (with optional port), IPv6 (bare, or bracketed with a port), and CIDR blocks used in IP mode. Reject
 * other content such as whitespace, line breaks, `;`, or brackets outside IPv6.
 */
export function isTrunkHost(value: string): boolean {
  if (value.length > 260) return false;
  if (NAME_OR_IPV4.test(value)) return true;
  if (isIP(value) === 6) return true;
  const bracketed = BRACKETED_IPV6.exec(value);
  if (bracketed) return isIP(bracketed[1] ?? "") === 6;
  const block = CIDR.exec(value);
  if (!block) return false;
  const family = isIP(block[1] ?? "");
  return family !== 0 && Number(block[2]) <= (family === 4 ? 32 : 128);
}

const DOTTED = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const V4_SPACE = new BlockList();
V4_SPACE.addSubnet("::ffff:0:0", 96, "ipv6");

/** Return 4 or 6 for a IP and 0 otherwise. Accept IPv4 with leading zeros as the voice process does. */
function ipFamily(text: string): 0 | 4 | 6 {
  if (DOTTED.test(text)) return text.split(".").every((part) => Number(part) <= 255) ? 4 : 0;
  return isIP(text) === 6 ? 6 : 0;
}

/**
 * What prevents a value already accepted by `isTrunkHost` from identifying a trunk by IP: a hostname when
 * inbound must be numeric, or a block broader than /16 for IPv4 or /32 for IPv6. An IPv6 block covering IPv4
 * space obeys the IPv4 minimum, as in the voice process.
 */
export function inboundAddressProblem(value: string): "name" | "too_wide" | null {
  const block = CIDR.exec(value);
  if (block) {
    const base = block[1] ?? "";
    const prefix = Number(block[2]);
    const family = ipFamily(base);
    if (family === 0) return "name";
    if (family === 4) return prefix < 16 ? "too_wide" : null;
    if (prefix < 32) return "too_wide";
    const range = new BlockList();
    range.addSubnet(base, prefix, "ipv6");
    return prefix < 112 && (range.check("::ffff:0:0", "ipv6") || V4_SPACE.check(base, "ipv6")) ? "too_wide" : null;
  }
  const host = /^\[(.+)\](?::\d+)?$/.exec(value)?.[1] ?? (ipFamily(value) === 6 ? value : value.replace(/:\d+$/, ""));
  return ipFamily(host) === 0 ? "name" : null;
}
