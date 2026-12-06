import { DEFAULT_LOCALE, LOCALES, type Locale } from "../i18n/locales";

export type OrganizationLanguage = Locale;

/**
 * New agents and menus use the organization's language from GET /auth/me, or English if unset.
 * The installation default is copied at organization creation. Existing agents and menus keep their saved language.
 */
export function proposedLanguage(organizationLanguage: unknown): OrganizationLanguage {
  return LOCALES.find((language) => language === organizationLanguage) ?? DEFAULT_LOCALE;
}
