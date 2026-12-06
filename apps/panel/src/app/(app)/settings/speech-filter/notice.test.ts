// The notice makes only claims supported by the provider's source (design R12, slice 7b). A country needs a
// source. For TypeSafe, make exactly the three privacy page claims.
import { describe, expect, it } from "vitest";
import en from "../../../../i18n/en/speech-filter";
import es from "../../../../i18n/es/speech-filter";
import type { Locale } from "../../../../i18n/locales";
import ptBR from "../../../../i18n/pt-BR/speech-filter";
import { noticeOf } from "./notice";

// Jev metadata as returned by the route. Its route test verifies that `deciders/jev.ts` declares it.
const jev = { provider: "typesafe", processingLocation: { kind: "country", country: "US", source: { url: "https://typesafe.ai/legal/privacy-policy", checkedOn: "2026-11-16" } } } as const;

const DICTIONARIES: Array<[Locale, typeof ptBR]> = [
  ["pt-BR", ptBR],
  ["en", en],
  ["es", es],
];

// Country names and abbreviations that the notice might assume, in all three languages.
const COUNTRY = /estados unidos|united states|\bEUA\b|\bUSA?\b|\bU\.S\.|eeuu|brasil|brazil|europ|irland|ireland|canad|alemanha|germany|alemania/i;

describe("Notice about where the text goes", () => {
  it.each(DICTIONARIES)("Names no country when the provider has not declared a location (%s)", (locale, t) => {
    for (const provider of ["typesafe", "acme"]) {
      const notice = noticeOf(t, { provider, processingLocation: { kind: "undeclared" } }, locale);
      const text = [...notice.lines, ...notice.sources.map((source) => source.text)].join(" ");
      expect(text).not.toMatch(COUNTRY);
      expect(notice.lines.at(-1)).toBe(t.location.undeclared.replace("{provider}", t.providers[provider] ?? provider));
    }
  });

  it.each(DICTIONARIES)("For Jev, states the three facts from the TypeSafe page and cites the page and date (%s)", (locale, t) => {
    const notice = noticeOf(t, jev, locale);
    // Keep data as long as reasonably necessary without a fixed deadline, delete on request, and host in
    // EUA. Make only those claims.
    expect(notice.lines).toEqual([...(t.retention.typesafe ?? []), t.location.country.replace("{provider}", "TypeSafe").replace("{country}", t.countries.US ?? "")]);
    expect(notice.lines).toHaveLength(3);
    // The retention and location source is the same page. Show one source with its date and the date it was
    // read.
    expect(notice.sources).toHaveLength(1);
    expect(notice.sources[0]?.url).toBe("https://typesafe.ai/legal/privacy-policy");
    expect(notice.sources[0]?.text).toMatch(/2025/);
    expect(notice.sources[0]?.text).toMatch(/2026/);
  });

  it.each(DICTIONARIES)("The TypeSafe wording stays within the stated retention period and policy (%s)", (_locale, t) => {
    const text = (t.retention.typesafe ?? []).join(" ");
    expect(text).not.toMatch(/\d+\s*(dias|days|días|meses|months|horas|hours)/i);
    expect(text).not.toMatch(/trein|train|entren|zero data|não guarda|does not keep|no guarda/i);
  });

  // Deletion as described by the page: upon request, once no longer reasonably necessary, unless legally
  // required (17/11 architect's adjustment). Omitting the conditions would overstate what the page promises.
  const DELETION: Record<Locale, string> = {
    "pt-BR": "A pedido, ela apaga esses dados ou os guarda de um jeito que não identifique a pessoa, quando eles não forem mais razoavelmente necessários, salvo se a lei a obrigar a guardá-los por mais tempo.",
    en: "On request, it deletes this data or keeps it in a form that does not identify the person once it is no longer reasonably necessary, unless the law requires it to keep the data longer.",
    es: "A pedido, borra esos datos o los guarda de una forma que no identifique a la persona cuando ya no sean razonablemente necesarios, salvo que la ley la obligue a guardarlos por más tiempo.",
  };
  it.each(DICTIONARIES)("The deletion wording includes both conditions from the page (%s)", (locale, t) => {
    expect(t.retention.typesafe?.[1]).toBe(DELETION[locale]);
  });

  // Confirmation covers everything sent: the caller's speech, the agent's last utterance, and vocabulary
  // terms.
  const CONFIRM: Record<Locale, string> = {
    "pt-BR": "O texto da ligação vai para a TypeSafe.",
    en: "The call's text goes to TypeSafe.",
    es: "El texto de la llamada va a TypeSafe.",
  };
  it.each(DICTIONARIES)("Confirmation says the call text goes to TypeSafe (%s)", (locale, t) => {
    expect(t.confirm.replace("{provider}", t.providers.typesafe ?? "")).toBe(CONFIRM[locale]);
  });

  it.each(DICTIONARIES)("A model running locally needs no provider notice (%s)", (locale, t) => {
    expect(noticeOf(t, { provider: "none", processingLocation: { kind: "this-server" } }, locale)).toEqual({ lines: [t.location["this-server"]], sources: [] });
  });

  it.each(DICTIONARIES)("Says when the provider policy has not been reviewed and makes no retention claim (%s)", (locale, t) => {
    const notice = noticeOf(t, { provider: "acme", processingLocation: { kind: "undeclared" } }, locale);
    expect(notice.lines[0]).toBe(t.retentionUnread);
    expect(notice.sources).toEqual([]);
  });
});
