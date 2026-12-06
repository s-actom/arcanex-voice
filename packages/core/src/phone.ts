// A Brazilian area code (DDD) contains no zeros. Mobile numbers have 9 digits and start with 9.
// Landlines have 8 digits and start with 2 through 5.
const BR_NATIONAL = /^[1-9][1-9](?:9\d{8}|[2-5]\d{7})$/;
// Service numbers have no DDD: 0800 and 0300 (remove the leading zero, leaving 800 or 300 plus
// seven digits), and national 4004 and 3003 numbers (eight total digits).
const BR_SERVICE = /^(?:[38]00\d{7}|(?:4004|3003)\d{4})$/;

/**
 * Normalizes a free-form phone number to E.164. Without `+`, interpret it as a number from the
 * default country. With `+`, accept other countries if the length is plausible.
 */
export function toE164(input: string, defaultCountry: "BR" = "BR"): string | null {
  const text = input.trim();
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, "");

  if (text.startsWith("+")) {
    if (digits.startsWith("55")) return brazilian(digits.slice(2));
    return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  }

  // Without `+`, only the default country is supported. There is one default country today.
  if (defaultCountry !== "BR") return null;
  // A leading zero is the long-distance prefix ("031...") and is outside the number.
  const national = digits.replace(/^0/, "");
  return brazilian(national) ?? (national.startsWith("55") ? brazilian(national.slice(2)) : null);
}

function brazilian(national: string): string | null {
  return BR_NATIONAL.test(national) || BR_SERVICE.test(national) ? `+55${national}` : null;
}

/**
 * Extracts the E.164 phone number from a WhatsApp ID (`5531999998888:12@s.whatsapp.net`,
 * `5531999998888@c.us`). An `@lid` (hidden number) is not a phone number. Older Brazilian mobile
 * numbers arrive without the ninth digit (`553188887777`, observed on a real call on 13/11/2026).
 * Restore the digit here so the number passes `toE164` and matches the same number typed in the
 * panel.
 */
export function phoneOfWhatsAppId(id: string | null | undefined): string | null {
  const digits = /^(\d{8,15})(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.exec(id ?? "")?.[1];
  if (!digits) return null;
  const withoutNinth = /^55([1-9][1-9])([6-9]\d{7})$/.exec(digits);
  return withoutNinth ? `+55${withoutNinth[1]}9${withoutNinth[2]}` : `+${digits}`;
}
