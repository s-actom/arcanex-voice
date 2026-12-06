// Voice notice makes only claims from the ElevenLabs pages (design R5, slice 1b and section 9.1, answer A of
// DESA-103). Quote retention as documented, cite EUA storage, and state that processing location is
// unspecified. The only country named is the storage location next to its source.
import { describe, expect, it } from "vitest";
import en from "../../../../i18n/en/voice";
import es from "../../../../i18n/es/voice";
import type { Locale } from "../../../../i18n/locales";
import ptBR from "../../../../i18n/pt-BR/voice";
import { noticeOf, VOICE_SOURCES } from "./notice";

// ElevenLabs metadata as returned by the route. Its route test verifies that `synthesizers/elevenlabs.ts`
// declares it.
const elevenlabs = { provider: "elevenlabs", processingLocation: { kind: "undeclared" } } as const;

const DICTIONARIES: Array<[Locale, typeof ptBR]> = [
  ["pt-BR", ptBR],
  ["en", en],
  ["es", es],
];

// Country names and abbreviations that the notice might assume, in all three languages.
const COUNTRY = /estados unidos|united states|\bEUA\b|\bUSA?\b|\bU\.S\.|eeuu|brasil|brazil|europ|irland|ireland|canad|alemanha|germany|alemania/gi;

const PRIVACY_POLICY = "https://elevenlabs.io/privacy-policy";
const ZERO_RETENTION = "https://elevenlabs.io/docs/eleven-api/resources/zero-retention-mode";

describe("Notice about where the agent's spoken text goes", () => {
  it.each(DICTIONARIES)("Names only the storage country and shows the source URL and date alongside it (%s)", (locale, t) => {
    const lines = noticeOf(t, elevenlabs, locale);
    const withCountry = lines.filter((line) => `${line.text} ${line.source?.text ?? ""}`.match(COUNTRY));
    expect(withCountry).toHaveLength(1);
    const [storage] = withCountry;
    // Mention the country once for storage, apart from the processing statement.
    expect(storage?.text.match(COUNTRY)).toHaveLength(1);
    expect(storage?.text).toBe(t.storage.replace("{provider}", "ElevenLabs").replace("{country}", t.countries.US ?? ""));
    expect(storage?.source?.url).toBe(PRIVACY_POLICY);
    // The page's date (9/10/2026) and the date it was read (17/11/2026).
    expect(storage?.source?.text).toMatch(/2026/);
    expect(storage?.source?.text).toMatch(/09|9\b/);
    expect(storage?.source?.text).toMatch(/17/);
    // No country is named by a source or by wording outside the cited source.
    for (const line of lines.filter((each) => each !== storage)) expect(`${line.text} ${line.source?.text ?? ""}`).not.toMatch(COUNTRY);
  });

  it.each(DICTIONARIES)("Says ElevenLabs does not disclose where it processes data (%s)", (locale, t) => {
    const lines = noticeOf(t, elevenlabs, locale);
    expect(lines.at(-1)?.text).toBe(t.location.undeclared.replace("{provider}", "ElevenLabs"));
    expect(lines.at(-1)?.source).toBeUndefined();
  });

  it.each(DICTIONARIES)("States the retention terms as written, cites the source, and says what is sent (%s)", (locale, t) => {
    const lines = noticeOf(t, elevenlabs, locale);
    const retention = t.retention.elevenlabs ?? [];
    expect(lines.map((line) => line.text)).toEqual([
      t.goes.replace("{provider}", "ElevenLabs"),
      ...retention,
      t.storage.replace("{provider}", "ElevenLabs").replace("{country}", t.countries.US ?? ""),
      t.location.undeclared.replace("{provider}", "ElevenLabs"),
    ]);
    // History stays until deletion, copies for 30 days, logs without a retention period, and zero retention
    // mode only on Enterprise.
    expect(retention).toHaveLength(4);
    expect(retention[1]).toMatch(/30/);
    expect(retention[3]).toMatch(/Enterprise/);
    expect(lines[retention.length]?.source?.url).toBe(ZERO_RETENTION);
    // Every statement stays within what the page documents.
    expect(retention.join(" ")).not.toMatch(/não guarda|does not keep|no guarda|apaga sozinh|deletes automatically|borra sol/i);
  });

  it("a fonte do armazenamento é a política de 9/10/2026, lida em 17/11/2026", () => {
    expect(VOICE_SOURCES.elevenlabs?.storage).toEqual({ country: "US", url: PRIVACY_POLICY, updated: "2026-10-09", read: "2026-11-17" });
    expect(VOICE_SOURCES.elevenlabs?.retention).toEqual({ url: ZERO_RETENTION, read: "2026-11-17" });
  });

  // Copy from design section 9.1 in all three languages.
  const CONFIRM: Record<Locale, string> = {
    "pt-BR": "O texto que o agente fala na ligação vai para a ElevenLabs. Ele pode repetir o que a pessoa disse, como nome, endereço e telefone.",
    en: "The text the agent speaks on the call goes to ElevenLabs. It may repeat what the caller said, such as name, address and phone number.",
    es: "El texto que el agente dice en la llamada va a ElevenLabs. Puede repetir lo que la persona dijo, como nombre, dirección y teléfono.",
  };
  it.each(DICTIONARIES)("Confirmation names the provider and what it receives (%s)", (locale, t) => {
    expect(t.confirm.replace("{provider}", t.providers.elevenlabs ?? "")).toBe(CONFIRM[locale]);
  });

  it.each(DICTIONARIES)("Says when no provider page has been reviewed and makes no retention or country claim (%s)", (locale, t) => {
    const lines = noticeOf(t, { provider: "acme", processingLocation: { kind: "undeclared" } }, locale);
    expect(lines.map((line) => line.text)).toEqual([t.goes.replace("{provider}", "acme"), t.retentionUnread, t.location.undeclared.replace("{provider}", "acme")]);
  });
});
