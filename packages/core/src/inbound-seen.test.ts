import { describe, expect, it } from "vitest";
import { INBOUND_SEEN_MAX, inAllowedList, inboundSeenOf, mergeInboundSeen, recentInboundSeen, type InboundSeen } from "./inbound-seen";
import { parseTrunkHost } from "./trunk-host";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const daysAgo = (days: number): string => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

describe("mergeInboundSeen (T2)", () => {
  it("adds a new address with one call and the current time", () => {
    expect(mergeInboundSeen({}, "203.0.113.9", NOW)).toEqual({ "203.0.113.9": { at: NOW.toISOString(), calls: 1 } });
  });

  it("increments the count and updates the time for an existing address while leaving the others intact", () => {
    const seen: InboundSeen = { "203.0.113.9": { at: daysAgo(3), calls: 40 }, "198.51.100.7": { at: daysAgo(1), calls: 2 } };
    expect(mergeInboundSeen(seen, "203.0.113.9", NOW)).toEqual({ "203.0.113.9": { at: NOW.toISOString(), calls: 41 }, "198.51.100.7": { at: daysAgo(1), calls: 2 } });
  });

  it("drops addresses unseen for more than 30 days and keeps addresses last seen exactly 30 days ago", () => {
    const seen: InboundSeen = { "198.51.100.1": { at: daysAgo(30.001), calls: 9 }, "198.51.100.2": { at: daysAgo(30), calls: 3 } };
    expect(mergeInboundSeen(seen, "203.0.113.9", NOW)).toEqual({ "198.51.100.2": { at: daysAgo(30), calls: 3 }, "203.0.113.9": { at: NOW.toISOString(), calls: 1 } });
  });

  it("adds the 33rd address and removes the oldest", () => {
    const seen: InboundSeen = Object.fromEntries(Array.from({ length: INBOUND_SEEN_MAX }, (_, index) => [`198.51.100.${index + 1}`, { at: daysAgo((index + 1) / 2), calls: 1 }]));
    const next = mergeInboundSeen(seen, "203.0.113.9", NOW);
    expect(Object.keys(next)).toHaveLength(INBOUND_SEEN_MAX);
    expect(next["203.0.113.9"]).toEqual({ at: NOW.toISOString(), calls: 1 });
    expect(next[`198.51.100.${INBOUND_SEEN_MAX}`]).toBeUndefined();
    expect(next[`198.51.100.${INBOUND_SEEN_MAX - 1}`]).toEqual({ at: daysAgo((INBOUND_SEEN_MAX - 1) / 2), calls: 1 });
  });
});

describe("inboundSeenOf e recentInboundSeen", () => {
  it("excludes malformed entries", () => {
    expect(inboundSeenOf(null)).toEqual({});
    expect(inboundSeenOf([1])).toEqual({});
    expect(inboundSeenOf({ a: { at: "ontem", calls: 1 }, b: { at: NOW.toISOString(), calls: 0 }, c: { at: NOW.toISOString(), calls: 1.5 }, d: "x", e: { at: NOW.toISOString(), calls: 2 } })).toEqual({ e: { at: NOW.toISOString(), calls: 2 } });
  });

  it("lists only addresses from the last 30 days, newest first", () => {
    const seen: InboundSeen = { old: { at: daysAgo(31), calls: 1 }, b: { at: daysAgo(2), calls: 1 }, a: { at: daysAgo(1), calls: 5 } };
    expect(recentInboundSeen(seen, NOW).map((entry) => entry.address)).toEqual(["a", "b"]);
  });
});

describe("inAllowedList", () => {
  it("includes listed addresses and addresses inside a block and excludes an address one step outside the block", () => {
    expect(inAllowedList("203.0.113.9", ["203.0.113.9"])).toBe(true);
    expect(inAllowedList("203.0.113.10", ["203.0.113.9"])).toBe(false);
    expect(inAllowedList("203.0.113.255", ["203.0.113.0/24"])).toBe(true);
    expect(inAllowedList("203.0.114.0", ["203.0.113.0/24"])).toBe(false);
    expect(inAllowedList("203.0.112.255", ["203.0.113.0/24"])).toBe(false);
    expect(inAllowedList("2001:db8:0:ffff::1", ["2001:db8::/48"])).toBe(true);
    expect(inAllowedList("2001:db8:1::", ["2001:db8::/48"])).toBe(false);
    expect(inAllowedList("2001:db8::1", ["2001:db8::1"])).toBe(true);
  });

  it("finds no match in an empty list, for malformed input, or when given a block instead of an address", () => {
    expect(inAllowedList("203.0.113.9", [])).toBe(false);
    expect(inAllowedList("lixo", ["0.0.0.0/0"])).toBe(false);
    expect(inAllowedList("203.0.113.0/24", ["203.0.113.0/24"])).toBe(false);
    expect(inAllowedList("203.0.113.9", ["lixo", "sip.operadora.example"])).toBe(false);
    expect(inAllowedList("1:2:3:4:5:6:7:8:9", ["::/0"])).toBe(false);
  });

  it("the range for each canonical form matches parseTrunkHost, the PBX filter", () => {
    const entries = ["203.0.113.9", "203.0.113.0/24", "10.0.0.0/8", "2001:db8::/48", "2001:db8::1", "::1", "::", "fe80::/10", "2001:db8:0:0:1::/80", "1:2:3:4:5:6:7:8"];
    const probes = ["203.0.113.9", "203.0.113.8", "10.255.255.255", "11.0.0.0", "2001:db8::1", "2001:db8:0:1::", "2001:db9::", "::1", "::", "::2", "fe80::1", "febf:ffff::1", "fec0::", "2001:db8::1:0:0:1", "1:2:3:4:5:6:7:8"];
    for (const entry of entries) {
      const host = parseTrunkHost(entry);
      if (host?.kind !== "address") throw new Error(entry);
      for (const probe of probes) {
        const ip = parseTrunkHost(probe);
        if (ip?.kind !== "address") throw new Error(probe);
        expect(inAllowedList(ip.match, [host.match]), `${probe} em ${entry}`).toBe(host.start <= ip.start && ip.start <= host.end);
      }
    }
  });
});
