/**
 * Benchmark stubs need no real key, audio, or network. Verify the cap reserves worst-case
 * per-minute cost before every session, report per-service spend, skip services without keys, and
 * redact output.
 */
import { afterEach, describe, expect, it } from "vitest";
import { carregarConjunto, type Frase } from "./conjunto";
import type { Linha } from "./linhas";
import { medirFrase, type ResultadoBruto } from "./metricas";
import { estimativaDoItem, rodada, semAsChaves, type Item, type PecasDaRodada } from "./rodada";
import assemblyai from "./servicos/assemblyai";
import deepgram from "./servicos/deepgram";
import soniox from "./servicos/soniox";
import type { ServicoMedido } from "./servicos/tipos";

const CHAVES = {
  BANCADA_DEEPGRAM_API_KEY: "deepgram-chave-falsa-1111aaaa",
  BANCADA_ASSEMBLYAI_API_KEY: "assemblyai-chave-falsa-2222bbbb",
  BANCADA_SONIOX_API_KEY: "soniox-chave-falsa-3333cccc",
  JEV_API_KEY: "jev-chave-falsa-4444dddd",
};

const anteriores = new Map(Object.keys(CHAVES).map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const [k, v] of anteriores) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const frase = carregarConjunto().frases[0] as Frase;

/**
 * The stub service lets the benchmark decide availability, reservation size, and where to attribute
 * spend.
 */
function falso(id: string, preco: { usdPorMinuto: number; tetoUsdPorMinuto?: number }, indisponivel: string | null = null): ServicoMedido {
  return {
    id,
    rotulo: `Falso ${id}`,
    modelo: "falso-1",
    preco: { ...preco, fonte: "teste", conferidoEm: "2026-11-15" },
    entrega: () => ({ taxaHz: 16000 }) as never,
    indisponivel: () => indisponivel,
    abrir: () => Promise.reject(new Error("a rodada não abre sessão: o medirItem é falso")),
  };
}

/** Each item lasts one minute, so its estimate equals the per-minute price. */
function itens(n: number): Item[] {
  return Array.from({ length: n }, () => ({ frase, voz: "falsa", ruido: null, pcm16k: Buffer.alloc(0), falaInicioMs: 500, falaFimMs: 2000, duracaoS: 60 }));
}

function resultado(servico: ServicoMedido, linha: Linha, comVocabulario: boolean, custoUsd: number, texto = frase.texto): ResultadoBruto {
  return {
    servico: servico.id,
    linha,
    vocabulario: comVocabulario,
    fraseId: frase.id,
    casos: frase.casos,
    voz: "falsa",
    ruido: null,
    medida: medirFrase(frase.texto, texto, frase.termos, frase.numeros),
    latenciaParcialMs: 100,
    latenciaFinalMs: 300,
    custoUsd,
    envio: { bytes: 0, duracaoMs: 0, atrasoMs: 0, atrasoMaxPedacoMs: 0, atrasoMaxEsperaMs: 0 },
    foraDoRitmo: false,
    transcricao: texto,
    erro: null,
  };
}

interface Montagem {
  pecas: PecasDaRodada;
  saida: string[];
  medidos: string[];
  montou: () => boolean;
}

/** Stub components use `custo` for the actual cost of each item by service. */
function montar(servicos: ServicoMedido[], opcoes: { itens?: number; custo?: (s: ServicoMedido) => number; texto?: string; ambiente?: NodeJS.ProcessEnv } = {}): Montagem {
  const saida: string[] = [];
  const medidos: string[] = [];
  let montou = false;
  const pecas: PecasDaRodada = {
    descobrirServicos: async () => servicos,
    montarItens: async () => ((montou = true), itens(opcoes.itens ?? 4)),
    medirItem: async (servico, linha, comVocabulario) => {
      medidos.push(servico.id);
      return resultado(servico, linha, comVocabulario, opcoes.custo?.(servico) ?? servico.preco.usdPorMinuto, opcoes.texto);
    },
    pastaTemporaria: async () => "/tmp/bancada-falsa",
    escrever: async () => {},
    medirLaya: async () => "Laya: falso",
    medirJev: async () => "Jev: falso",
    saida: (linha) => void saida.push(linha),
    progresso: (texto) => void saida.push(texto),
    ambiente: opcoes.ambiente ?? {},
  };
  return { pecas, saida, medidos, montou: () => montou };
}

const UMA_LINHA = ["--linhas", "estreita", "--vocabulario", "com"];

describe("o teto dos externos", () => {
  it("reserves the worst-case per-minute cost (tetoUsdPorMinuto) for every item and stops before the cap", async () => {
    // Billing is by session. Audio costs 1 per minute, but the worst case and actual item cost are
    // both 3.
    const sessao = falso("sessao", { usdPorMinuto: 1, tetoUsdPorMinuto: 3 });
    const m = montar([sessao], { itens: 10, custo: () => 3 });
    const orcamento = await rodada(["--teto-usd", "7", ...UMA_LINHA], m.pecas);
    // 3 + 3 fit under 7; a third totals 9. Reserving only the audio price (1) would admit it and
    // exceed the cap.
    expect(m.medidos).toHaveLength(2);
    expect(orcamento.gasto).toBe(6);
    expect(orcamento.gasto).toBeLessThanOrEqual(orcamento.tetoUsd);
    expect(m.saida).toContain("- sessao, line estreita, with vocabulary: stopped at the budget cap (US$ 6.0000 spent) before case 3 of 10");
    expect(m.saida).toContain("\nSpend: US$ 6.0000 of US$ 7.");
  });

  it("uses tetoUsdPorMinuto when available and usdPorMinuto otherwise", () => {
    expect(estimativaDoItem(falso("a", { usdPorMinuto: 1, tetoUsdPorMinuto: 3 }), { duracaoS: 30 })).toBe(1.5);
    expect(estimativaDoItem(falso("b", { usdPorMinuto: 1 }), { duracaoS: 30 })).toBe(0.5);
  });

  it("shares one cap across the run so the second service sees the budget left by the first", async () => {
    const a = falso("a", { usdPorMinuto: 2 });
    const b = falso("b", { usdPorMinuto: 2 });
    const m = montar([a, b], { itens: 3 });
    const orcamento = await rodada(["--teto-usd", "9", ...UMA_LINHA], m.pecas);
    expect(m.medidos).toEqual(["a", "a", "a", "b"]);
    expect(orcamento.gasto).toBe(8);
    expect(m.saida).toContain("- b, line estreita, with vocabulary: stopped at the budget cap (US$ 8.0000 spent) before case 2 of 3");
  });

  it("a zero cap runs free services and skips billable ones", async () => {
    const pago = falso("pago", { usdPorMinuto: 0.01 });
    const local = falso("local", { usdPorMinuto: 0 });
    const m = montar([local, pago], { itens: 2 });
    await rodada(["--teto-usd", "0", ...UMA_LINHA], m.pecas);
    expect(m.medidos).toEqual(["local", "local"]);
  });
});

describe("spend by service", () => {
  it("reports each service’s spend separately", async () => {
    const a = falso("deepgram-falso", { usdPorMinuto: 0.25 });
    const b = falso("soniox-falso", { usdPorMinuto: 0.5 });
    const m = montar([a, b], { itens: 2 });
    const orcamento = await rodada(["--teto-usd", "10", ...UMA_LINHA], m.pecas);
    expect(orcamento.porServico()).toEqual([["deepgram-falso", 0.5], ["soniox-falso", 1]]);
    expect(m.saida).toContain("- deepgram-falso: US$ 0.5000");
    expect(m.saida).toContain("- soniox-falso: US$ 1.0000");
    expect(m.saida).toContain("\nSpend: US$ 1.5000 of US$ 10.");
  });
});

describe("service without a key", () => {
  it("skips the service and explains why in the unmeasured section", async () => {
    const comChave = falso("com", { usdPorMinuto: 0.1 });
    const semChave = falso("sem", { usdPorMinuto: 0.1 }, "API key missing (BANCADA_SEM_API_KEY)");
    const m = montar([comChave, semChave], { itens: 2 });
    await rodada(["--teto-usd", "10", ...UMA_LINHA], m.pecas);
    expect(m.medidos).toEqual(["com", "com"]);
    expect(m.saida).toContain("- sem: API key missing (BANCADA_SEM_API_KEY)");
  });

  it("with no keys, skips all three external services and generates no audio", async () => {
    for (const k of Object.keys(CHAVES)) delete process.env[k];
    const m = montar([deepgram, assemblyai, soniox]);
    await rodada(["--teto-usd", "10", ...UMA_LINHA], m.pecas);
    expect(m.medidos).toEqual([]);
    expect(m.montou()).toBe(false);
    expect(m.saida).toContain("- deepgram: API key missing (BANCADA_DEEPGRAM_API_KEY)");
    expect(m.saida).toContain("- assemblyai: API key missing (BANCADA_ASSEMBLYAI_API_KEY)");
    expect(m.saida).toContain("- soniox: API key missing (BANCADA_SONIOX_API_KEY)");
  });
});

describe("o filtro", () => {
  it("gives Jev and Laya the same full filter dataset and reports its contents", async () => {
    const m = montar([]);
    const recebidos: { quem: string; ids: string[]; vocabulario: readonly string[] }[] = [];
    m.pecas.medirLaya = async (itens, vocabulario) => (recebidos.push({ quem: "laya", ids: itens.map((i) => i.id), vocabulario }), "Laya: falso");
    m.pecas.medirJev = async (itens, vocabulario) => (recebidos.push({ quem: "jev", ids: itens.map((i) => i.id), vocabulario }), "Jev: falso");
    await rodada(["--teto-usd", "1", "--decisor", "laya,jev", "--limite", "2"], m.pecas);
    expect(recebidos.map((r) => r.quem)).toEqual(["laya", "jev"]);
    // --limite limits transcription phrases. The filter gets the full dataset.
    expect(recebidos[0]?.ids.length).toBeGreaterThan(50);
    expect(recebidos[1]?.ids).toEqual(recebidos[0]?.ids);
    expect(recebidos[1]?.vocabulario).toEqual(recebidos[0]?.vocabulario);
    const tudo = m.saida.join("\n");
    expect(tudo).toMatch(/Filter dataset: \d+ items \(reading \d+, including \d+ "nenhum"\. Background \d+\. End of turn \d+\)/);
    expect(tudo).toMatch(/Expected term among reading choices: (\d+) of \1\./);
  });

  it("stops the run and reports the overage when a service exceeds its reservation", async () => {
    // Worst case 0.01 per minute, but the first item costs 1, well below the cap of 10.
    const a = falso("a", { usdPorMinuto: 0.01 });
    const m = montar([a], { itens: 4, custo: () => 1 });
    const orcamento = await rodada(["--teto-usd", "10", ...UMA_LINHA], m.pecas);
    expect(m.medidos).toEqual(["a"]);
    expect(orcamento.excesso).toBeGreaterThan(0.9);
    expect(m.saida.join("\n")).toContain(`a, line estreita, with vocabulary: stopped because actual cost exceeded the worst-case reservation by US$ ${orcamento.excesso.toFixed(8)}`);
  });
});

describe("keeps keys out of benchmark output", () => {
  it("with all four environment keys set, keeps every key out of run output", async () => {
    Object.assign(process.env, CHAVES);
    // The fixture deliberately includes a key to exercise redaction even if a path adds it to the
    // output.
    const vazamento = `transcrição com ${CHAVES.BANCADA_DEEPGRAM_API_KEY}`;
    const indiscreto = { ...falso(`servico-${CHAVES.JEV_API_KEY}`, { usdPorMinuto: 0 }), rotulo: `rótulo ${CHAVES.BANCADA_SONIOX_API_KEY}` };
    const m = montar([deepgram, assemblyai, soniox, indiscreto], { itens: 2, texto: vazamento, ambiente: process.env });
    m.pecas.medirJev = async () => `Jev: erro com ${CHAVES.JEV_API_KEY}`;
    await rodada(["--teto-usd", "10", "--decisor", "jev", ...UMA_LINHA], m.pecas);
    // All three services ran with keys available, and output contains the table and spend.
    expect(m.medidos).toContain("deepgram");
    expect(m.medidos).toContain("assemblyai");
    expect(m.medidos).toContain("soniox");
    const tudo = m.saida.join("\n");
    expect(tudo).toContain("## Transcription");
    expect(tudo).toContain("- deepgram: US$");
    expect(tudo).toContain("Jev: erro com ***");
    expect(tudo).toContain("rótulo ***");
    for (const chave of Object.values(CHAVES)) expect(tudo).not.toContain(chave);
  });

  it("semAsChaves replaces only environment values for *_API_KEY variables", () => {
    const ambiente = { BANCADA_X_API_KEY: "valor-da-chave-x", JEV_API_KEY: "valor-da-chave-jev", OUTRA: "valor-que-nao-e-chave", CURTA_API_KEY: "abc" };
    expect(semAsChaves("a valor-da-chave-x b valor-da-chave-jev c valor-que-nao-e-chave abc", ambiente)).toBe("a *** b *** c valor-que-nao-e-chave abc");
  });

  it("does not start without --teto-usd", async () => {
    const m = montar([falso("a", { usdPorMinuto: 0 })]);
    await expect(rodada([], m.pecas)).rejects.toThrow("--teto-usd is required");
    expect(m.medidos).toEqual([]);
  });
});
