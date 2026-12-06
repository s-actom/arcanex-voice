import { describe, expect, it } from "vitest";
import { allowedView, filterOff, seenView, trunkFailure } from "./trunk-status";

describe("trunkFailure", () => {
  const leftOut = "This line was left out of the telephony configuration: a line recognized by IP accepts an address block of at most /16 (IPv4) or /32 (IPv6).";

  it("shows the reason of a line left out of the configuration, and of a line that asks for attention", () => {
    expect(trunkFailure({ status: "fail", lastError: leftOut })).toBe(leftOut);
    expect(trunkFailure({ status: "warn", lastError: "Try again in a minute." })).toBe("Try again in a minute.");
  });

  it("shows nothing for a working line, a line not tested yet, a new line or a failure without a reason", () => {
    expect(trunkFailure({ status: "ok", lastError: leftOut })).toBeNull();
    expect(trunkFailure({ status: "unverified", lastError: leftOut })).toBeNull();
    expect(trunkFailure(null)).toBeNull();
    expect(trunkFailure({ status: "fail", lastError: null })).toBeNull();
    expect(trunkFailure({ status: "fail", lastError: "" })).toBeNull();
  });
});

describe("filterOff", () => {
  const empty = { inboundAllowed: [] as string[] };
  it("a line with a name that never resolved is in the server without a filter, also when the provider does not answer", () => {
    expect(filterOff({ ...empty, status: "warn", lastError: "The telephony server does not know yet which addresses this line receives calls from; its filter stays off." }, true)).toBe(true);
    expect(filterOff({ ...empty, status: "fail", lastError: "The provider does not answer." }, true)).toBe(true);
  });

  it("not before the first apply, not for a line left out, not with addresses, not with a numeric host", () => {
    expect(filterOff({ ...empty, status: "unverified", lastError: null }, true)).toBe(false);
    expect(filterOff({ ...empty, status: "fail", lastError: "This line was left out of the telephony configuration: a line that registers needs user and password." }, true)).toBe(false);
    expect(filterOff({ inboundAllowed: ["203.0.113.7"], status: "warn", lastError: null }, true)).toBe(false);
    expect(filterOff({ ...empty, status: "fail", lastError: "The provider does not answer." }, false)).toBe(false);
  });
});

describe("allowedView", () => {
  const neverResolved = { status: "warn", lastError: "The telephony server does not know yet which addresses this line receives calls from; its filter stays off." };
  const notApplied = { status: "unverified", lastError: null };
  const leftOut = { status: "fail", lastError: "This line was left out of the telephony configuration: a line that registers needs user and password." };
  const register = (inboundFilter: boolean, inboundAllowed: string[], state: { status: string; lastError: string | null }) => ({ authMode: "register" as const, inboundFilter, inboundAllowed, ...state });

  it("1: filter on with addresses: accepts only from the list and refuses the others", () => {
    expect(allowedView(register(true, ["203.0.113.7"], neverResolved), true)).toEqual({ label: "allowed", value: "list", others: true, warning: null });
  });

  it("2: filter on, empty list, line in the server with a name that never resolved: no filter yet", () => {
    expect(allowedView(register(true, [], neverResolved), true)).toEqual({ label: "allowed", value: "allowedEmpty", others: false, warning: null });
  });

  it("3: filter on, empty list, line not applied or left out: no address", () => {
    expect(allowedView(register(true, [], notApplied), true)).toEqual({ label: "allowed", value: "allowedNone", others: false, warning: null });
    expect(allowedView(register(true, [], leftOut), true)).toEqual({ label: "allowed", value: "allowedNone", others: false, warning: null });
  });

  it("4: filter off with addresses: the list is what the filter would accept, never what the server accepts now", () => {
    expect(allowedView(register(false, ["203.0.113.7"], neverResolved), true)).toEqual({ label: "allowedIfOn", value: "list", others: false, warning: "filterSwitchedOff" });
  });

  it("5: filter off, empty list, line in the server: any address, and turning the filter on does not close it", () => {
    expect(allowedView(register(false, [], neverResolved), true)).toEqual({ label: "allowed", value: "allowedAny", others: false, warning: "filterSwitchedOffEmpty" });
    expect(allowedView(register(false, [], { status: "fail", lastError: "The provider does not answer." }), true).value).toBe("allowedAny");
  });

  it("6: filter off, empty list, line not applied or left out: no address now, any address once applied", () => {
    expect(allowedView(register(false, [], notApplied), true)).toEqual({ label: "allowed", value: "allowedNone", others: false, warning: "filterSwitchedOffPending" });
    expect(allowedView(register(false, [], leftOut), true)).toEqual({ label: "allowed", value: "allowedNone", others: false, warning: "filterSwitchedOffPending" });
    expect(allowedView(register(false, [], neverResolved), false).value).toBe("allowedNone");
  });

  it("a line by IP filters always, whatever the column says: only states 1 to 3", () => {
    const ip = (inboundAllowed: string[], state: { status: string; lastError: string | null }) => ({ authMode: "ip" as const, inboundFilter: false, inboundAllowed, ...state });
    expect(allowedView(ip(["203.0.113.0/24"], neverResolved), false)).toEqual({ label: "allowed", value: "list", others: true, warning: null });
    expect(allowedView(ip([], neverResolved), true)).toEqual({ label: "allowed", value: "allowedEmpty", others: false, warning: null });
    expect(allowedView(ip([], notApplied), false)).toEqual({ label: "allowed", value: "allowedNone", others: false, warning: null });
  });
});

describe("seenView (T6)", () => {
  const NOW = new Date("2026-11-30T12:00:00.000Z");
  const yesterday = "2026-11-29T12:00:00.000Z";
  const line = (inboundFilter: boolean, inboundAllowed: string[], inboundSeen: Record<string, { at: string; calls: number }>) =>
    seenView({ authMode: "register", inboundFilter, inboundAllowed, inboundSeen }, NOW);

  it("1: filter off, every call came from the list: turning the filter on refuses none", () => {
    expect(line(false, ["203.0.113.9"], { "203.0.113.9": { at: yesterday, calls: 41 } })).toEqual({
      rows: [{ address: "203.0.113.9", calls: 41, at: yesterday, inList: true }],
      conclusion: { kind: "seenAllInList" },
    });
  });

  it("2: filter off, some call came from outside the list: names the addresses, nothing is added", () => {
    const view = line(false, ["203.0.113.9"], { "203.0.113.9": { at: yesterday, calls: 41 }, "198.51.100.7": { at: "2026-11-30T10:00:00.000Z", calls: 2 } });
    expect(view?.conclusion).toEqual({ kind: "seenSomeOutside", addresses: ["198.51.100.7"] });
    expect(view?.rows.map((row) => [row.address, row.inList])).toEqual([
      ["198.51.100.7", false],
      ["203.0.113.9", true],
    ]);
  });

  it("3: filter off, no call in the last 30 days: the screen does not know yet", () => {
    expect(line(false, ["203.0.113.9"], {})).toEqual({ rows: [], conclusion: { kind: "seenNone" } });
    expect(line(false, ["203.0.113.9"], { "203.0.113.9": { at: "2026-10-30T11:59:59.000Z", calls: 9 } })).toEqual({ rows: [], conclusion: { kind: "seenNone" } });
  });

  it("4: filter off with an empty list (a name that never resolved): the list and no new sentence", () => {
    expect(line(false, [], { "203.0.113.9": { at: yesterday, calls: 3 } })).toEqual({ rows: [{ address: "203.0.113.9", calls: 3, at: yesterday, inList: false }], conclusion: null });
    expect(line(false, [], {})).toEqual({ rows: [], conclusion: null });
  });

  it("5: filter on: only the list, without a sentence", () => {
    expect(line(true, ["203.0.113.9"], { "198.51.100.7": { at: yesterday, calls: 1 } })).toEqual({ rows: [{ address: "198.51.100.7", calls: 1, at: yesterday, inList: false }], conclusion: null });
    expect(line(true, ["203.0.113.9"], {})).toEqual({ rows: [], conclusion: null });
  });

  it("an address inside a /24 and an IPv6 inside a /48 are on the list; one off by one is not", () => {
    const allowed = ["203.0.113.0/24", "2001:db8::/48"];
    expect(line(false, allowed, { "203.0.113.200": { at: yesterday, calls: 1 }, "2001:db8:0:9::1": { at: yesterday, calls: 1 } })?.conclusion).toEqual({ kind: "seenAllInList" });
    expect(line(false, allowed, { "203.0.113.200": { at: yesterday, calls: 1 }, "203.0.114.0": { at: yesterday, calls: 1 } })?.conclusion).toEqual({ kind: "seenSomeOutside", addresses: ["203.0.114.0"] });
    expect(line(false, allowed, { "2001:db8:1::": { at: yesterday, calls: 1 } })?.conclusion).toEqual({ kind: "seenSomeOutside", addresses: ["2001:db8:1::"] });
    expect(line(false, ["203.0.113.9"], { "203.0.113.10": { at: yesterday, calls: 1 } })?.conclusion).toEqual({ kind: "seenSomeOutside", addresses: ["203.0.113.10"] });
  });

  it("a line recognized by IP has no block", () => {
    expect(seenView({ authMode: "ip", inboundFilter: false, inboundAllowed: ["203.0.113.9"], inboundSeen: { "203.0.113.9": { at: yesterday, calls: 1 } } }, NOW)).toBeNull();
  });
});
