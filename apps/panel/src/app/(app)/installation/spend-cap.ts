// Enter the monthly cap in dollars with up to two decimals and a comma or period. Send cents, with an empty
// value meaning no cap. Skip invalid values because `Number` would produce `NaN` and JSON would send that as
// `null`, clearing the cap.
const SPEND_CAP_FIELD = /^\d+(?:[.,]\d{1,2})?$/;
export const spendCapField = (cents: number | null): string => (cents === null ? "" : (cents / 100).toFixed(2));
export function spendCapValue(field: string): { ok: true; cents: number | null } | { ok: false } {
  const text = field.trim();
  if (text === "") return { ok: true, cents: null };
  if (!SPEND_CAP_FIELD.test(text)) return { ok: false };
  const [whole = "0", fraction = ""] = text.replace(",", ".").split(".");
  return { ok: true, cents: Number(whole) * 100 + Number(fraction.padEnd(2, "0")) };
}
