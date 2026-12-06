import { describe, expect, it } from "vitest";
import { inboundFilterOn } from "./inbound-filter";

describe("inboundFilterOn (R14, contrato 11)", () => {
  it("always filters IP-based lines, applies the column only to registration-based lines, and treats it as enabled when missing", () => {
    expect(inboundFilterOn({ authMode: "ip", inboundFilter: false })).toBe(true);
    expect(inboundFilterOn({ authMode: "ip", inboundFilter: true })).toBe(true);
    expect(inboundFilterOn({ authMode: "register", inboundFilter: false })).toBe(false);
    expect(inboundFilterOn({ authMode: "register", inboundFilter: true })).toBe(true);
    expect(inboundFilterOn({ authMode: "register" })).toBe(true);
  });
});
