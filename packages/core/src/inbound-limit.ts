import { z } from "zod";

/**
 * Maximum simultaneous inbound carrier calls per organization. The operator sets it in Settings
 * (`inbound.max_concurrent_calls` in `settings`). If unset, use the default. Browser and outbound
 * calls have separate limits and do not count here.
 */
export const INBOUND_LIMIT_SETTING = "inbound.max_concurrent_calls";
export const DEFAULT_INBOUND_LIMIT = 5;
export const inboundLimitSchema = z.number().int().min(1).max(50);

/** Effective limit from `settings`. Use the default if missing or out of range. */
export function inboundLimitOf(stored: unknown): number {
  const parsed = inboundLimitSchema.safeParse(stored);
  return parsed.success ? parsed.data : DEFAULT_INBOUND_LIMIT;
}
