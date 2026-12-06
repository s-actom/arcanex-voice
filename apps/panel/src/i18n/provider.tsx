"use client";

import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_LOCALE, type Locale } from "./locales";

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export const useLocale = (): Locale => useContext(LocaleContext);

/** Each screen imports its own dictionaries. English defines their shape. */
export function useDict<T>(ptBR: NoInfer<T>, en: T, es: NoInfer<T>): T {
  const locale = useLocale();
  return locale === "pt-BR" ? ptBR : locale === "es" ? es : en;
}
