export const DEFAULT_LOCALE = "en";
export const LOCALES = [DEFAULT_LOCALE, "pt-BR", "es"] as const;
export type Locale = (typeof LOCALES)[number];
export const LOCALE_COOKIE = "dv_locale";
export const THEME_COOKIE = "dv_theme";

/** Use the language selected in this browser. Fresh sessions start in English. */
export function pickLocale(cookie: string | undefined): Locale {
  return LOCALES.find((locale) => locale === cookie) ?? DEFAULT_LOCALE;
}

/** Replaces named placeholders, as in `fill("{n} calls", { n: 3 })`. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
}
