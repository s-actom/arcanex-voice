import { describe, expect, it } from "vitest";
import { amountMarks, amountShown } from "./amount";

describe("amountShown", () => {
  it("Shows the amount, including zero, when all lines are measured", () => {
    expect(amountShown(0, false)).toBe("money");
    expect(amountShown(1234, false)).toBe("money");
  });

  it("Omits the amount when it is zero and a line was unmeasured", () => {
    expect(amountShown(0, true)).toBe("unmeasured");
  });

  it("Shows both the amount and the marker when part of the cost was measured", () => {
    expect(amountShown(12, true)).toBe("money-and-unmeasured");
  });
});

describe("amountMarks", () => {
  it("0/0: shows the amount without a marker", () => {
    expect(amountMarks(0, 0, 0)).toEqual({ shown: "money", estimated: false });
    expect(amountMarks(1234, 0, 0)).toEqual({ shown: "money", estimated: false });
  });

  it("Shows only the unmeasured marker when no lines were measured and the amount is zero", () => {
    expect(amountMarks(0, 2, 0)).toEqual({ shown: "unmeasured", estimated: false });
  });

  it("Shows the amount and a partially unmeasured marker when measured and unmeasured lines coexist", () => {
    expect(amountMarks(12, 1, 0)).toEqual({ shown: "money-and-unmeasured", estimated: false });
  });

  it("Shows the amount next to the estimate marker", () => {
    expect(amountMarks(30, 0, 1)).toEqual({ shown: "money", estimated: true });
  });

  it("Shows the unmeasured marker when estimated and unmeasured lines total zero", () => {
    expect(amountMarks(0, 1, 1)).toEqual({ shown: "unmeasured", estimated: true });
  });

  it("Shows both markers when estimated and unmeasured lines have a nonzero cost", () => {
    expect(amountMarks(30, 1, 1)).toEqual({ shown: "money-and-unmeasured", estimated: true });
  });
});
