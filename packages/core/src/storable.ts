/**
 * Converts a value for database storage: remove `U+0000` and replace lone surrogates with `U+FFFD`
 * from all strings, including keys. `jsonb` rejects both and `text` rejects `U+0000`. Preserve
 * other controls, emoji, accents, and the six-character literal `\u0000`. Respect `toJSON`,
 * including on dates, as `JSON.stringify` does. Return cyclic values as given because they cannot
 * be serialized here. The writer handles them.
 */
export function storableJson<T>(value: T): T {
  try {
    return clean(value, new Set()) as T;
  } catch (cause) {
    if (cause === CYCLE) return value;
    throw cause;
  }
}

/**
 * Storable JSON text for a pre-serialized parameter targeting `jsonb`:
 * `JSON.stringify(storableJson(value))`. Sanitize before serializing. Afterward `U+0000` and lone
 * surrogates turn into escapes (`\u0000`, `\ud800`) that `storableParam` cannot distinguish from
 * literal text, and `jsonb` rejects them.
 */
export function storableJsonText(value: unknown): string {
  return JSON.stringify(storableJson(value));
}

/**
 * Sanitizes a query parameter before it goes to the driver (`queryOf` in `with-org.ts`). Strings
 * use the same cleanup as `storableJson`. Clean arrays element by element and keep them as arrays
 * because the driver sends them as Postgres arrays (`text[]`). Leave dates, bytes, `null`, numbers,
 * and booleans for the driver to convert. Other objects go through `storableJson` before the driver
 * runs `JSON.stringify`.
 */
export function storableParam(value: unknown): unknown {
  if (typeof value === "string") return cleanText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(storableParam);
  if (value instanceof Date || ArrayBuffer.isView(value)) return value;
  return storableJson(value);
}

const CYCLE = Symbol("cycle");

/**
 * Lone surrogate: a high surrogate without a following low surrogate, or a low surrogate without a
 * preceding high surrogate. Same definition as `toWellFormed`.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Text as stored and compared by the database. Removes `U+0000` and replaces lone surrogates with
 * `U+FFFD`. Both `storableJson` and `storableParam` use this cleanup for their strings.
 */
export function cleanText(text: string): string {
  return text.replaceAll("\u0000", "").replace(LONE_SURROGATE, "\uFFFD");
}

function clean(value: unknown, open: Set<object>): unknown {
  if (typeof value === "string") return cleanText(value);
  if (value === null || typeof value !== "object") return value;
  if (open.has(value)) throw CYCLE;
  open.add(value);
  try {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function") return clean((value as { toJSON: () => unknown }).toJSON(), open);
    if (Array.isArray(value)) return value.map((item) => clean(item, open));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[cleanText(key)] = clean(item, open);
    return out;
  } finally {
    open.delete(value);
  }
}
