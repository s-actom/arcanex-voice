import { describe, expect, it } from "vitest";
import { forgetTarget } from "./forget-target";

describe("forgetTarget: the number named in the \"Esquecer\" confirmation", () => {
  it("Normalizes the input the same way as the route", () => {
    expect(forgetTarget("31999990000")).toBe("+5531999990000");
    expect(forgetTarget(" (31) 99999-0000 ")).toBe("+5531999990000");
    expect(forgetTarget("+55 31 99999-0000")).toBe("+5531999990000");
  });

  it("Rejects an invalid number before opening confirmation", () => {
    expect(forgetTarget("999990000")).toBeNull();
    expect(forgetTarget("")).toBeNull();
    expect(forgetTarget("abc")).toBeNull();
  });
});
