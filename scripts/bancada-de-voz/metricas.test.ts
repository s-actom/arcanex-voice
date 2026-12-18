import { describe, expect, it } from "vitest";
import { distanciaDePalavras, medirFrase, percentil, tabelar, type ResultadoBruto } from "./metricas";
import { normalizar, numeroPresente, termoExato } from "./normalizacao";
import { carregarConjunto, conferirConjunto } from "./conjunto";

const ENVIO_NO_RITMO = { bytes: 32000, duracaoMs: 1000, atrasoMs: 0, atrasoMaxPedacoMs: 0, atrasoMaxEsperaMs: 0 };

describe("normalizar", () => {
  it("lowercases and removes punctuation while retaining accents and cedillas", () => {
    expect(normalizar("Aqui é o Miguel Mendonça!")).toEqual(["aqui", "é", "o", "miguel", "mendonça"]);
    expect(normalizar("mendonca")).not.toEqual(normalizar("Mendonça"));
  });

  it("treats numbers written in words and digits as equivalent", () => {
    expect(normalizar("o pedido é o 10.348")).toEqual(normalizar("o pedido é o dez mil trezentos e quarenta e oito"));
    expect(normalizar("termina em quatro sete dois")).toEqual(normalizar("termina em 472"));
    expect(normalizar("termina em quatrocentos e setenta e dois")).toEqual(normalizar("termina em 472"));
    expect(normalizar("às três e quinze")).toEqual(normalizar("às 3:15"));
    expect(normalizar("às 3h15")).toEqual(normalizar("às 3:15"));
    expect(normalizar("em dois mil e vinte")).toEqual(["em", "2020"]);
    expect(normalizar("vinte e um")).toEqual(["21"]);
  });
});

describe("acerto em nomes", () => {
  it("requires exact spelling and rejects missing accents or cedillas", () => {
    expect(termoExato("aqui é o Miguel Mendonça.", "Mendonça")).toBe(true);
    expect(termoExato("aqui é o Miguel Mendonca.", "Mendonça")).toBe(false);
    expect(termoExato("aqui é o Miguel meu dom", "Mendonça")).toBe(false);
    expect(termoExato("Miguel Mendonçaso", "Mendonça")).toBe(false);
    expect(termoExato("sou cliente da Desk Voice", "ARCANEX Voice")).toBe(false);
  });

  it("requires exact case for names", () => {
    expect(termoExato("aqui é o miguel mendonça", "Mendonça")).toBe(false);
    expect(termoExato("sou cliente da Deskvoice", "ARCANEX Voice")).toBe(false);
  });

  it("compares numbers after normalization", () => {
    expect(numeroPresente("o pedido é o dez mil trezentos e quarenta e oito", "10.348")).toBe(true);
    expect(numeroPresente("o pedido é o 10.384", "10.348")).toBe(false);
  });

  it("counts a phrase as correct only when all marked terms are correct", () => {
    expect(medirFrase("Falo com a Iracema Tupinambá?", "falo com a Iracema Tupinamba", ["Iracema", "Tupinambá"], []).termosCertos).toBe(false);
    expect(medirFrase("Bom dia", "bom dia", [], []).termosCertos).toBeNull();
  });
});

describe("WER e percentil", () => {
  it("counts substitutions, insertions, and deletions", () => {
    expect(distanciaDePalavras(["a", "b", "c"], ["a", "x", "c", "d"])).toBe(2);
    expect(distanciaDePalavras(["a", "b"], [])).toBe(2);
  });

  it("nearest-rank percentile", () => {
    expect(percentil([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentil([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 95)).toBe(19);
    expect(percentil([], 95)).toBeNull();
  });

  it("totals edit and word counts per group and counts phrases without final transcripts", () => {
    const base = { servico: "s", linha: "estreita", vocabulario: true, voz: "v", ruido: null, custoUsd: 0, envio: ENVIO_NO_RITMO, foraDoRitmo: false } as const;
    const resultados: ResultadoBruto[] = [
      { ...base, fraseId: "a", casos: ["nomes"], medida: { palavras: 4, edicoes: 1, termosCertos: true }, latenciaParcialMs: 300, latenciaFinalMs: 500 },
      { ...base, fraseId: "b", casos: ["nomes"], medida: { palavras: 6, edicoes: 6, termosCertos: false }, latenciaParcialMs: null, latenciaFinalMs: null },
    ];
    const [todos] = tabelar(resultados);
    expect(todos).toMatchObject({ caso: "todos", frases: 2, wer: 0.7, acertoEmNomes: 0.5, semFinal: 1, finalP95: 500, foraDoRitmo: 0 });
  });

  it("counts off-pace cases separately, keeps their WER, and excludes them from latency and missing-final counts", () => {
    const base = { servico: "s", linha: "larga", vocabulario: false, voz: "v", ruido: null, custoUsd: 0, envio: ENVIO_NO_RITMO, foraDoRitmo: false } as const;
    const resultados: ResultadoBruto[] = [
      { ...base, fraseId: "a", casos: ["numeros"], medida: { palavras: 5, edicoes: 0, termosCertos: true }, latenciaParcialMs: 900, latenciaFinalMs: 1200 },
      { ...base, fraseId: "b", casos: ["numeros"], medida: { palavras: 5, edicoes: 5, termosCertos: false }, latenciaParcialMs: 26000, latenciaFinalMs: null, envio: { ...ENVIO_NO_RITMO, atrasoMs: 12000 }, foraDoRitmo: true },
    ];
    const [todos] = tabelar(resultados);
    expect(todos).toMatchObject({ frases: 2, wer: 0.5, foraDoRitmo: 1, semFinal: 0, parcialP95: 900, finalP95: 1200 });
  });
});

describe("conjunto", () => {
  it("validates every marked name and number in the pt-BR manifest", () => {
    const conjunto = carregarConjunto();
    expect(conjunto.frases.length).toBeGreaterThan(0);
    for (const f of conjunto.frases) for (const n of f.numeros) expect(numeroPresente(f.texto, n), `${f.id}: ${n}`).toBe(true);
  });

  it("rejects absent terms and unknown cases", () => {
    const frase = { id: "a", texto: "Aqui é o Miguel", casos: ["nomes"], termos: ["Mendonça"], numeros: [] };
    expect(() => conferirConjunto({ versao: 1, idioma: "pt-BR", frases: [frase] })).toThrow(/is absent/);
    expect(() => conferirConjunto({ versao: 1, idioma: "pt-BR", frases: [{ ...frase, termos: [], casos: ["fala-atipica"] }] })).toThrow(/casos/);
  });
});
