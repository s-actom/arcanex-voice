import { BlockList, isIP } from "node:net";

// Addresses outside the public internet: internal networks, the local host, link-local (where cloud
// metadata lives, 169.254.169.254 and fd00:ec2::254), CGNAT, multicast, and reserved ranges.
// `BlockList` checks IPv4-mapped IPv6 (::ffff:a.b.c.d) against IPv4 rules.
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 96],
  ["64:ff9b::", 96],
  // A faixa de uso local do NAT64 (RFC 8215) embute IPv4 como a global acima: `64:ff9b:1::a00:1`
  // chega em `10.0.0.1` numa rede IPv6-only com NAT64.
  ["64:ff9b:1::", 48],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  // 6to4 (RFC 3056) and Teredo (RFC 4380) include an IPv4 destination inside the address.
  ["2002::", 16],
  ["2001::", 32],
  // IPv4-translated addresses (SIIT, RFC 7915): `::ffff:0:a.b.c.d` embeds IPv4 like the mapped form
  // but adds a zero. The IPv4 check that `BlockList` uses for `::ffff:a.b.c.d` does not cover it.
  ["::ffff:0:0:0", 96],
  // Legacy site-local addresses (RFC 3879). Deprecated, but some networks still route them
  // internally. They are outside `fc00::/7`.
  ["fec0::", 10],
  // Discard prefix (RFC 6666). Never a real destination.
  ["100::", 64],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}
