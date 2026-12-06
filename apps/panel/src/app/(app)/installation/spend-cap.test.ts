// Monthly cap field (R8, slice 7c): dollars in the panel, cents in API, and avoid accidental `null`. `null`
// removes the cap.
import { describe, expect, it } from "vitest";
import { spendCapField, spendCapValue } from "./spend-cap";

describe("Monthly spending cap field", () => {
  it("Converts dollars to cents with a period or comma while avoiding floating-point error", () => {
    expect(spendCapValue("50")).toEqual({ ok: true, cents: 5000 });
    expect(spendCapValue("49.90")).toEqual({ ok: true, cents: 4990 });
    expect(spendCapValue("0,29")).toEqual({ ok: true, cents: 29 });
    expect(spendCapValue("1.1")).toEqual({ ok: true, cents: 110 });
    expect(spendCapValue(" 0 ")).toEqual({ ok: true, cents: 0 });
  });

  it("An empty field means no cap, and invalid values are omitted", () => {
    expect(spendCapValue("")).toEqual({ ok: true, cents: null });
    expect(spendCapValue("   ")).toEqual({ ok: true, cents: null });
    for (const bad of ["abc", "-5", "1.234", "1e3", "1.", ".5", "R$ 10"]) expect(spendCapValue(bad), bad).toEqual({ ok: false });
  });

  it("Shows the saved cap in dollars or an empty field when unset", () => {
    expect(spendCapField(null)).toBe("");
    expect(spendCapField(4990)).toBe("49.90");
    expect(spendCapValue(spendCapField(4990))).toEqual({ ok: true, cents: 4990 });
  });
});
