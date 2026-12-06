import { describe, expect, it } from "vitest";
import { estimateCostCents, estimateCostMicrocents } from "./pricing";

const base = { checkedOn: "2026-11-10", source: "teste" };

describe("estimateCostCents", () => {
  it("charges by time and rounds up", () => {
    expect(estimateCostCents({ ...base, centsPerMinute: 6 }, { seconds: 60 })).toBe(6);
    expect(estimateCostCents({ ...base, centsPerMinute: 6 }, { seconds: 61 })).toBe(7);
  });

  it("charges for input and output tokens", () => {
    const pricing = { ...base, centsPerMillionInputTokens: 300, centsPerMillionOutputTokens: 1200 };
    expect(estimateCostCents(pricing, { inputTokens: 1_000_000, outputTokens: 500_000 })).toBe(900);
    expect(estimateCostCents(pricing, { inputTokens: 1 })).toBe(1);
  });

  it("adds time and token charges when the price includes both", () => {
    const pricing = { ...base, centsPerMinute: 2, centsPerMillionInputTokens: 100, centsPerMillionOutputTokens: 100 };
    expect(estimateCostCents(pricing, { seconds: 90, inputTokens: 2_000_000, outputTokens: 1_000_000 })).toBe(303);
  });

  it("empty usage or missing pricing for the used dimension costs zero", () => {
    expect(estimateCostCents({ ...base, centsPerMinute: 6 }, {})).toBe(0);
    expect(estimateCostCents(base, { seconds: 600, inputTokens: 1000 })).toBe(0);
  });

  it("floating-point noise does not add a cent", () => {
    expect(estimateCostCents({ ...base, centsPerMinute: 0.1 }, { seconds: 1800 })).toBe(3);
  });

  it("microcents preserve a call reading that costs only 0.034 cents", () => {
    // gpt-5-nano at 5 cents per million input and 40 per million output prices a 6,000-character transcript
    // and short reply at 0.034 cents. Whole-cent rounding would charge 1 cent, about thirty times the listed
    // cost.
    const nano = { ...base, centsPerMillionInputTokens: 5, centsPerMillionOutputTokens: 40 };
    expect(estimateCostMicrocents(nano, { inputTokens: 6_000, outputTokens: 100 })).toBe(34_000);
    expect(estimateCostCents(nano, { inputTokens: 6_000, outputTokens: 100 })).toBe(1);
  });

  it("retains the cost of a single gpt-5-nano input token at 5 microcents", () => {
    const nano = { ...base, centsPerMillionInputTokens: 5 };
    expect(estimateCostMicrocents(nano, { inputTokens: 1 })).toBe(5);
    expect(estimateCostMicrocents(nano, {})).toBe(0);
    expect(estimateCostMicrocents({ ...base, centsPerMinute: 6 }, { seconds: 60 })).toBe(6_000_000);
  });
});
