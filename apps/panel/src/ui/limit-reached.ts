import { fill } from "../i18n/locales";
import type { CommonDictionary } from "../i18n/en/common";

/**
 * Creation refusal above an organization limit (section 3.4 of the R8 design) in the panel's locale. Include
 * count and limit from API in `detail`. Without those numbers, use `null` so the panel falls back to the
 * general `organization_limit_reached` message.
 */
export function limitReachedText(code: string, detail: Record<string, string | number> | undefined, t: CommonDictionary["limitReached"]): string | null {
  const { kind, count, limit } = detail ?? {};
  if (code !== "organization_limit_reached" || (kind !== "trunks" && kind !== "agents") || typeof count !== "number" || typeof limit !== "number") return null;
  // When 1 applies, use singular "já tem 1 linha telefônica". `{limit}` has no noun and stays the same.
  if (count === 1) return fill(kind === "trunks" ? t.trunksOne : t.agentsOne, { limit });
  return fill(t[kind], { count, limit });
}
