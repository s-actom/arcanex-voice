import { describe, expect, it } from "vitest";
import { AGREEMENT_TERMS, isAgreementOnly } from "./agreement";

describe("isAgreementOnly: short acknowledgments do not interrupt the agent (slice 6, R-lista)", () => {
  it.each([
    ["pt-BR", ["aham", "Sim.", "uhum", "Certo!", "tá", "Tá, tá.", "sim sim", "ok, entendi", "É.", "isso"]],
    ["en-US", ["uh-huh", "Uh huh.", "mhm", "Yeah.", "okay", "Got it.", "I see", "right, right"]],
    ["es-MX", ["ajá", "Sí.", "vale", "claro", "ya, ya", "entiendo", "mhm"]],
  ])("each language uses its own list (%s)", (language, said) => {
    for (const text of said) expect(isAgreementOnly(text, language), text).toBe(true);
  });

  it("matches every word on the design’s list", () => {
    const language = { pt: "pt-BR", en: "en", es: "es" } as const;
    for (const [key, terms] of Object.entries(AGREEMENT_TERMS)) {
      for (const term of terms) expect(isAgreementOnly(term, language[key as keyof typeof language]), term).toBe(true);
    }
  });

  it("'não', 'no', 'espera', and 'wait' interrupt", () => {
    expect(isAgreementOnly("não", "pt-BR")).toBe(false);
    expect(isAgreementOnly("Não, espera.", "pt-BR")).toBe(false);
    expect(isAgreementOnly("espera", "pt-BR")).toBe(false);
    expect(isAgreementOnly("no", "en")).toBe(false);
    expect(isAgreementOnly("wait", "en")).toBe(false);
    expect(isAgreementOnly("no", "es")).toBe(false);
  });

  it("'sim, mas...' stops being acknowledgment at 'mas'", () => {
    expect(isAgreementOnly("sim,", "pt-BR")).toBe(true);
    expect(isAgreementOnly("sim, mas", "pt-BR")).toBe(false);
    expect(isAgreementOnly("yeah but", "en")).toBe(false);
  });

  it("questions, numbers, and unlisted words interrupt", () => {
    expect(isAgreementOnly("sim, 15 horas", "pt-BR")).toBe(false);
    expect(isAgreementOnly("certo, e o preço?", "pt-BR")).toBe(false);
    expect(isAgreementOnly("got", "en")).toBe(false);
  });

  it("does not share lists across languages and preserves interruption for languages without a list", () => {
    expect(isAgreementOnly("vale", "pt-BR")).toBe(false);
    expect(isAgreementOnly("aham", "en")).toBe(false);
    expect(isAgreementOnly("ok", "fr-FR")).toBe(false);
  });

  it("does not treat text without words as agreement", () => {
    expect(isAgreementOnly("", "pt-BR")).toBe(false);
    expect(isAgreementOnly(" ... ", "pt-BR")).toBe(false);
  });
});
