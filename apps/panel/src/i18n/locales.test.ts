import { describe, expect, it } from "vitest";
import { LOCALES, pickLocale } from "./locales";

const dictionaries = import.meta.glob<{ default: Record<string, unknown> }>("./{en,pt-BR,es}/*.ts", { eager: true });
const areas = (locale: string): string[] => Object.keys(dictionaries)
  .filter((name) => name.startsWith(`./${locale}/`))
  .map((name) => name.split("/").at(-1) ?? "")
  .sort();

function leaves(value: unknown, key = ""): Record<string, string> {
  if (typeof value === "string") return { [key]: value };
  if (!value || typeof value !== "object") throw new Error(`Unexpected value at ${key}`);
  return Object.assign({}, ...Object.entries(value).map(([field, entry]) => leaves(entry, key ? `${key}.${field}` : field)));
}

const placeholders = (text: string): string[] => [...text.matchAll(/\{\w+\}/g)].map(([argument]) => argument).sort();
// Catch common Portuguese and Spanish words left in the English catalog. Language review covers other wording.
const nonEnglishWords = /(?<!\p{L})(?:não|você|ligação|chamada|pendência|configuração|usuário|aviso padrão|llamada|contraseña|grabación|conexión)(?!\p{L})/iu;

describe("dashboard language", () => {
  it("uses English for fresh sessions and ignores invalid cookies", () => {
    expect([undefined, "", "pt", "fr", "ES"].map(pickLocale)).toEqual(["en", "en", "en", "en", "en"]);
  });

  it.each(LOCALES)("preserves the saved %s locale", (locale) => {
    expect(pickLocale(locale)).toBe(locale);
  });
});

describe("dashboard dictionaries", () => {
  it("has the same features in every locale", () => {
    expect(areas("en")).not.toHaveLength(0);
    expect(areas("pt-BR")).toEqual(areas("en"));
    expect(areas("es")).toEqual(areas("en"));
  });

  it.each(areas("en"))("preserves the keys and placeholders in %s", (area) => {
    const source = leaves(dictionaries[`./en/${area}`]?.default);
    for (const locale of ["pt-BR", "es"]) {
      const target = leaves(dictionaries[`./${locale}/${area}`]?.default);
      expect(Object.keys(target).sort(), `${locale}/${area} keys`).toEqual(Object.keys(source).sort());
      for (const [key, text] of Object.entries(source)) {
        expect(placeholders(target[key] ?? ""), `${locale}/${area}:${key} placeholders`).toEqual(placeholders(text));
      }
    }
  });

  it.each(areas("en"))("catches common translation leaks in %s", (area) => {
    for (const [key, text] of Object.entries(leaves(dictionaries[`./en/${area}`]?.default))) {
      expect(text, `en/${area}:${key}`).not.toMatch(nonEnglishWords);
      expect(text.trim(), `en/${area}:${key}`).not.toBe("");
    }
  });
});
