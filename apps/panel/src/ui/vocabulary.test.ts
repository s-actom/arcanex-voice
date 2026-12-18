import { describe, expect, it } from "vitest";
import en from "../i18n/en/agents";
import es from "../i18n/es/agents";
import pt from "../i18n/pt-BR/agents";
import { readVocabulary, vocabularyCountText, vocabularyErrorText, vocabularyLines } from "./vocabulary";

describe("vocabularyLines", () => {
  it("An empty input or one with only Enter yields an empty list", () => {
    expect(vocabularyLines("")).toEqual([]);
    expect(vocabularyLines("\n\n  \n")).toEqual([]);
  });

  it("splits on any line break and ignores only trailing blank lines", () => {
    expect(vocabularyLines("Mendonça\r\nArcanex Voice\rPix\n\n")).toEqual(["Mendonça", "Arcanex Voice", "Pix"]);
    expect(vocabularyLines("Mendonça\n\nPix")).toEqual(["Mendonça", "", "Pix"]);
  });
});

describe("readVocabulary", () => {
  it("An empty field saves [], as for a user who has never set it", () => {
    expect(readVocabulary("")).toEqual({ count: 0, result: { ok: true, terms: [] } });
  });

  it("apara cada termo, como a API", () => {
    expect(readVocabulary("  Mendonça \nArcanex Voice\n")).toEqual({ count: 2, result: { ok: true, terms: ["Mendonça", "Arcanex Voice"] } });
  });

  it("a blank line in the middle is an empty term, as in the API", () => {
    expect(readVocabulary("Mendonça\n \nPix").result).toMatchObject({ ok: false, problem: { kind: "empty", position: 2 } });
  });

  it("Counts the entered terms even above the limit", () => {
    const text = Array.from({ length: 51 }, (_, index) => `termo ${index}`).join("\n");
    const read = readVocabulary(text);
    expect(read.count).toBe(51);
    expect(read.result).toMatchObject({ ok: false, problem: { kind: "too_many", count: 51 } });
  });
});

describe("vocabularyErrorText", () => {
  const cases: [string, string][] = [
    ["Mendonça\nmendonça", 'A linha 2 repete "mendonça". Maiúscula e minúscula contam como o mesmo termo.'],
    ["<b>", "A linha 1 tem < ou > ou um caractere de controle, como tabulação. Tire esse caractere."],
    ["com\ttab", "A linha 1 tem < ou > ou um caractere de controle, como tabulação. Tire esse caractere."],
    [`ok\n${"ç".repeat(61)}`, "A linha 2 tem 61 caracteres. O limite é 60 por termo."],
    ["a\n\nb", "A linha 2 está em branco. Apague a linha ou escreva um termo nela."],
    [Array.from({ length: 51 }, (_, index) => `t${index}`).join("\n"), "São no máximo 50 termos, e a lista tem 51."],
  ];
  it.each(cases)("%j → %s", (text, message) => {
    const { result } = readVocabulary(text);
    if (result.ok) throw new Error("expected a refusal");
    expect(vocabularyErrorText(result.problem, pt)).toBe(message);
  });

  it("Every message is populated in all three languages", () => {
    for (const [text] of cases) {
      const { result } = readVocabulary(text);
      if (result.ok) throw new Error("expected a refusal");
      for (const dict of [pt, en, es]) expect(vocabularyErrorText(result.problem, dict)).not.toMatch(/\{\w+\}/);
    }
  });
});

it("o contador diz N de 50", () => {
  expect(vocabularyCountText(3, pt)).toBe("3 de 50");
  expect(vocabularyCountText(0, en)).toBe("0 of 50");
});
