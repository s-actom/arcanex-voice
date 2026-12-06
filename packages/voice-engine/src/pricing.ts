import type { EnginePricing, Usage } from "./types";

/** Microcents per cent. The smaller unit stores fractional cents. */
export const MICROCENTS_PER_CENT = 1_000_000;

/** Cost in cents from the pricing table, summing time and tokens before rounding. */
function exactCostCents(pricing: EnginePricing, usage: Usage): number {
  return (
    ((usage.seconds ?? 0) / 60) * (pricing.centsPerMinute ?? 0) +
    ((usage.inputTokens ?? 0) / 1e6) * (pricing.centsPerMillionInputTokens ?? 0) +
    ((usage.outputTokens ?? 0) / 1e6) * (pricing.centsPerMillionOutputTokens ?? 0) +
    ((usage.textInputTokens ?? 0) / 1e6) * (pricing.centsPerMillionTextInputTokens ?? pricing.centsPerMillionInputTokens ?? 0) +
    ((usage.cachedInputTokens ?? 0) / 1e6) * (pricing.centsPerMillionCachedInputTokens ?? pricing.centsPerMillionInputTokens ?? 0) +
    ((usage.textOutputTokens ?? 0) / 1e6) * (pricing.centsPerMillionTextOutputTokens ?? pricing.centsPerMillionOutputTokens ?? 0)
  );
}

/**
 * Cost in microcents (1 cent = 1 000 000 µ¢), rounded to an integer in that unit. Use this for
 * providers that charge less than a cent per request. A gpt-5-nano input token costs 5 µ¢, and
 * classifying a call costs about 0.03 cents. Rounding each classification up to 1 cent would store
 * roughly thirty times the listed cost. The smallest rate increment in use is 0.5 µ¢, so microcent
 * rounding retains individual token usage.
 */
export function estimateCostMicrocents(pricing: EnginePricing, usage: Usage): number {
  // A half-microcent excess can come from floating-point noise. Rounding to the nearest microcent
  // keeps `0.1 cent × 1800 s` from gaining an extra microcent.
  return Math.max(0, Math.round(exactCostCents(pricing, usage) * MICROCENTS_PER_CENT));
}

/**
 * US cents rounded up from the same microcent value. This is the rounded view of
 * `estimateCostMicrocents`. For fractional costs, store microcents and round once at the total. The
 * voice meter rounds up on each read and bills the difference between two rounded totals.
 */
export function estimateCostCents(pricing: EnginePricing, usage: Usage): number {
  // The tolerance prevents floating-point noise such as 3.0000000000000004 from costing an extra
  // cent.
  return Math.max(0, Math.ceil(estimateCostMicrocents(pricing, usage) / MICROCENTS_PER_CENT - 1e-9));
}
