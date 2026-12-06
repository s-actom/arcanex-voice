import { describe, expect, it } from "vitest";
import { remoteAddressOf } from "./inbound-seen";

describe("remoteAddressOf (T1)", () => {
  it("returns the canonical IP from the address Asterisk reports", () => {
    expect(remoteAddressOf("203.0.113.9:5060")).toBe("203.0.113.9");
    expect(remoteAddressOf("203.0.113.9")).toBe("203.0.113.9");
    expect(remoteAddressOf("[2001:DB8:0::1]:5060")).toBe("2001:db8::1");
    expect(remoteAddressOf("[2001:db8::1]")).toBe("2001:db8::1");
    expect(remoteAddressOf("2001:db8:0:0::1")).toBe("2001:db8::1");
    expect(remoteAddressOf("[::ffff:203.0.113.9]:5060")).toBe("203.0.113.9");
  });

  it("returns null for empty, hostname, CIDR, and malformed inputs", () => {
    for (const value of ["", null, undefined, "sip.operadora.example", "sip.operadora.example:5060", "203.0.113.0/24", "203.0.113.9/32", "2001:db8::/48", "lixo", "999.1.1.1:5060", "203.0.113.9:0", "[2001:db8::1]:70000", "1.2.3"]) {
      expect(remoteAddressOf(value), String(value)).toBeNull();
    }
  });
});
