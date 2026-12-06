import { ANALYST_NO_OBJECTION } from "@deskvoice/core/analysts";

const KEY_MAX = 30;

/**
 * Create an objection key from its label in lowercase without accents, replacing other characters with `_`.
 * Limit it to 30 characters and distinguish it from `none` and existing keys (design R6, section 3.1).
 * Events store the key, so generate it once and keep it through label edits.
 */
export function objectionKeyFor(label: string, taken: readonly string[]): string {
  const base =
    label
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, KEY_MAX)
      .replace(/_+$/, "") || "objecao";
  const used = new Set([...taken, ANALYST_NO_OBJECTION]);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${base.slice(0, KEY_MAX - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}
