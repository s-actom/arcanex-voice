import { isIP } from "node:net";

export const UNKNOWN_IP = "unknown";

/**
 * Number of trusted proxies in front of the panel.
 *
 * Default to 0. Without a trusted proxy, the caller controls the header. The installer writes 1 when it
 * starts the installation's Caddy or the panel can be reached only through a local proxy. Keep 0 for a
 * directly exposed panel.
 */
export function trustedProxyHops(env: Record<string, string | undefined>): number {
  const raw = env.TRUSTED_PROXY_HOPS ?? "0";
  // Treat anything other than a small integer as 0 so no header is trusted.
  return /^\d$/.test(raw) ? Number(raw) : 0;
}

/**
 * Find the caller's address from `x-forwarded-for`.
 *
 * The client can set any value. Each proxy only appends the address of its incoming connection. Trust the
 * entry written by our outermost proxy, the `hops` item from the right. Reading the first item let a caller
 * rotate its "IP" between sign-in attempts to escape the limit.
 *
 * Return `unknown` when there is no trusted proxy or header, there are fewer entries than hops, or the
 * selected entry is not an address.
 */
export function clientIp(forwardedFor: string | null, hops: number): string {
  if (hops < 1 || !forwardedFor) return UNKNOWN_IP;
  const items = forwardedFor.split(",").map((item) => item.trim());
  const candidate = items[items.length - hops];
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate : UNKNOWN_IP;
}

/**
 * Normalize the address for the attempt limit. Count the full IPv4 address. For IPv6, count the /64 prefix
 * because a VPS often gets a full /64, and counting full addresses would give that user 2^64 free
 * "addresses" to evade the limit. Treat IPv4 mapped to IPv6 (`::ffff:a.b.c.d`) as IPv4. Keep values that are
 * not addresses as supplied, including `unknown`.
 */
export function addressBucket(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1] && isIP(mapped[1]) === 4) return mapped[1];
  if (isIP(ip) !== 6) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("%")[0]!.split("::");
  const left = head ? head.split(":") : [];
  const right = ip.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = ip.includes("::") ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
