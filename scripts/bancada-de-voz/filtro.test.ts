/**
 * Exercise filter fixtures and scoring (R12, slice 1c). Reject malformed datasets that would
 * distort accuracy and verify per-question metrics with stubs that deliberately make mistakes.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { carregarConjunto, vocabularioDoConjunto } from "./conjunto";
import { avaliar, carregarFiltro, compactar, conferirFiltro, coberturaDasOpcoes, distancia, opcoesDaLeitura, pedidosDoFiltro, semelhanca, tabelaDoFiltro, type ItemDoFiltro, type PedidoDoFiltro, type Registro, type RespostaDaPergunta, type Tipo } from "./filtro";

const vocabulario = vocabularioDoConjunto(carregarConjunto());
const manifesto = JSON.parse(readFileSync(new URL("./conjunto/filtro-pt-br.json", import.meta.url), "utf8")) as { itens: ItemDoFiltro[] };
const itens = carregarFiltro(vocabulario).itens;
const doTipo = (t: Tipo): ItemDoFiltro[] => itens.filter((i) => i.tipo === t);

/** Change or add one manifest item to exercise validation. */
function com(mudar: (itens: ItemDoFiltro[]) => ItemDoFiltro[]): unknown {
  return { ...manifesto, itens: mudar(structuredClone(manifesto.itens)) };
}

describe("o manifesto do filtro", () => {
  it("requires an expected answer per item and a misheard case for each vocabulary term", () => {
    expect(itens.length).toBeGreaterThan(0);
    for (const t of vocabulario) expect(doTipo("leitura").some((i) => i.esperado === t), t).toBe(true);
    expect(doTipo("leitura").filter((i) => i.esperado === "nenhum").length).toBeGreaterThanOrEqual(8);
  });

  it("balances both answers in the 'fundo' and 'terminou' cases so a constant response scores 50%", () => {
    const parte = (t: Tipo, r: string): number => doTipo(t).filter((i) => i.esperado === r).length / doTipo(t).length;
    expect(parte("fundo", "pessoa")).toBe(0.5);
    expect(parte("terminou", "terminou")).toBe(0.5);
  });

  it("requires misheard terms to differ by at least two letters after stripping accents, spaces, and punctuation", () => {
    for (const i of doTipo("leitura")) {
      if (i.tipo !== "leitura" || i.esperado === "nenhum") continue;
      expect(distancia(compactar(i.errado ?? ""), compactar(i.esperado)), i.id).toBeGreaterThanOrEqual(2);
    }
  });

  it("includes the expected term as a choice in every reading item", () => {
    expect(coberturaDasOpcoes(itens, vocabulario)).toEqual({ cobertos: doTipo("leitura").length, total: doTipo("leitura").length, fora: [] });
  });

  it("rejects a 'fundo' dataset with one answer because never marking background would score 100%", () => {
    expect(() => conferirFiltro(com((l) => l.map((i) => (i.tipo === "fundo" ? { ...i, esperado: "pessoa" } : i))), vocabulario)).toThrow(/"fundo" needs/);
    expect(() => conferirFiltro(com((l) => l.map((i) => (i.tipo === "terminou" ? { ...i, esperado: "terminou" } : i))), vocabulario)).toThrow(/"terminou" needs/);
  });

  it("rejects misheard terms that differ by only one letter or by accents and spaces", () => {
    const mendonca = (errado: string) => com((l) => l.map((i) => (i.id === "leitura-02" ? { ...i, trecho: `O sobrenome é ${errado}, pode anotar.`, errado } : i)));
    expect(() => conferirFiltro(mendonca("Mendonca"), vocabulario)).toThrow(/is already in the excerpt|Use an edit distance/);
    expect(() => conferirFiltro(mendonca("Men donça"), vocabulario)).toThrow(/is already in the excerpt/);
    expect(() => conferirFiltro(mendonca("Mendonsa"), vocabulario)).toThrow(/has edit distance 1/);
    expect(() => conferirFiltro(mendonca("meu dom"), vocabulario)).not.toThrow();
  });

  it("rejects terms without a misheard example, datasets without a no-substitution case, and correctly spelled targets in the passage", () => {
    expect(() => conferirFiltro(com((l) => l.filter((i) => i.esperado !== "Joinville")), vocabulario)).toThrow(/no misspelling of "Joinville"/);
    expect(() => conferirFiltro(com((l) => l.filter((i) => i.esperado !== "nenhum")), vocabulario)).toThrow(/"nenhum"/);
    expect(() => conferirFiltro(com((l) => l.map((i) => (i.id === "leitura-29" ? { ...i, trecho: "Eu queria saber do Miguel." } : i))), vocabulario)).toThrow(/"Miguel" is already in the excerpt/);
  });

  it("rejects final punctuation that reveals the 'terminou' answer", () => {
    expect(() => conferirFiltro(com((l) => l.map((i) => (i.id === "terminou-13" ? { ...i, trecho: `${i.trecho}...` } : i))), vocabulario)).toThrow(/punctuation/);
  });
});

describe("reading choices", () => {
  it("matches difflib ratio() similarity", () => {
    const pares: [string, string, number][] = [["mendonça", "mendonça,", 0.941176], ["miguel", "aqui", 0.2], ["tupinambá", "tupinambá?", 0.947368], ["deskvoice", "desk", 0.615385], ["abcd", "bcda", 0.75], ["assunção", "assim", 0.461538]];
    for (const [a, b, esperado] of pares) expect(semelhanca(a, b)).toBeCloseTo(esperado, 5);
    expect(semelhanca("", "")).toBe(1);
  });

  it("finds a term split across words and sorts the choices alphabetically with 'nenhum' last", () => {
    const opcoes = opcoesDaLeitura("O sobrenome é meu dom, pode anotar.", vocabulario);
    expect(opcoes).toContain("Mendonça");
    expect(opcoes).toHaveLength(5);
    expect(opcoes.at(-1)).toBe("nenhum");
    expect(opcoes.slice(0, -1)).toEqual([...opcoes.slice(0, -1)].sort((a, b) => a.localeCompare(b, "pt-BR")));
  });

  it("creates one request with all three questions and one with the item’s question, with the excerpt in state only", () => {
    const item = itens.find((i) => i.id === "fundo-13") as ItemDoFiltro;
    const [passada, sozinha] = pedidosDoFiltro([item], vocabulario);
    expect(passada?.estado).toBe(`Agente: ${item.agente}\nPessoa: ${item.trecho}`);
    expect(Object.keys(passada?.perguntas ?? {})).toEqual(["fundo", "terminou", "leitura"]);
    expect(Object.keys(sozinha?.perguntas ?? {})).toEqual(["fundo"]);
    expect(JSON.stringify(passada?.perguntas)).not.toContain(item.trecho);
  });
});

/** The stub decision maker uses a supplied rule and fixed latency for each request. */
function decidir(regra: (item: ItemDoFiltro, pedido: PedidoDoFiltro) => Partial<Record<Tipo, RespostaDaPergunta>>, lista: readonly ItemDoFiltro[] = itens): Map<number, Registro[]> {
  const registros = pedidosDoFiltro(lista, vocabulario).map((pedido): Registro => ({ pedido, ms: 100, ok: true, respostas: regra(pedido.item, pedido) }));
  return new Map([[1, registros]]);
}
const noul = (v: number): RespostaDaPergunta => ({ type: "noul", noul: v });
const escolha = (c: string, confidence = 0.9): RespostaDaPergunta => ({ type: "choice", choice: c, confidence });
/** A resposta certa da pergunta do item; as outras perguntas recebem 0,5 e "nenhum". */
function certo(item: ItemDoFiltro): Partial<Record<Tipo, RespostaDaPergunta>> {
  const r: Partial<Record<Tipo, RespostaDaPergunta>> = { fundo: noul(0.5), terminou: noul(0.5), leitura: escolha("nenhum") };
  if (item.tipo === "leitura") r.leitura = escolha(item.esperado);
  if (item.tipo === "fundo") r.fundo = noul(item.esperado === "pessoa" ? 0.95 : 0.05);
  if (item.tipo === "terminou") r.terminou = noul(item.esperado === "terminou" ? 0.95 : 0.05);
  return r;
}
const linha = (tabela: string, pergunta: Tipo): string => tabela.split("\n").find((l) => l.startsWith(`| 1 | ${pergunta} |`)) ?? "";
const acerto = (a: number, b: number): string => `${a}/${b} (${Math.round((100 * a) / b)}%)`;

describe("scores against stub decision makers with known wrong answers", () => {
  const n = { leitura: doTipo("leitura").length, fundo: doTipo("fundo").length, terminou: doTipo("terminou").length };
  const semTroca = doTipo("leitura").filter((i) => i.esperado === "nenhum").length;

  it("a correct decision maker scores 100% in all three questions", () => {
    const tabela = tabelaDoFiltro(decidir(certo));
    for (const t of ["leitura", "fundo", "terminou"] as const) expect(linha(tabela, t)).toContain(`| ${n[t]} | ${acerto(n[t], n[t])} | ${acerto(n[t], n[t])} | 100 / 100 | 100 / 100 | 0 |`);
  });

  it("missing one in three cases for one question lowers only that question’s score by the expected amount", () => {
    for (const t of ["leitura", "fundo", "terminou"] as const) {
      const lista = doTipo(t);
      const erradas = new Set(lista.filter((_, k) => k % 3 === 0).map((i) => i.id));
      const tabela = tabelaDoFiltro(
        decidir((item) => {
          const r = certo(item);
          if (!erradas.has(item.id)) return r;
          if (item.tipo === "leitura") r.leitura = escolha(item.esperado === "nenhum" ? "Miguel" : "nenhum");
          else r[item.tipo] = noul(1 - ((r[item.tipo] as { noul: number }).noul));
          return r;
        }),
      );
      expect(linha(tabela, t), t).toContain(`| ${acerto(n[t] - erradas.size, n[t])} | ${acerto(n[t] - erradas.size, n[t])} |`);
      for (const outra of (["leitura", "fundo", "terminou"] as const).filter((o) => o !== t)) expect(linha(tabela, outra)).toContain(acerto(n[outra], n[outra]));
    }
  });

  it("includes no-substitution cases so a model that always substitutes loses items without terms", () => {
    // Always substitute a term: pick the correct one when present, otherwise pick the first option.
    const tabela = tabelaDoFiltro(decidir((item, pedido) => {
      const r = certo(item);
      const opcoes = Object.keys((pedido.perguntas.leitura as { criteria: Record<string, string> } | undefined)?.criteria ?? {});
      if (item.tipo === "leitura") r.leitura = escolha(item.esperado === "nenhum" ? (opcoes[0] as string) : item.esperado);
      return r;
    }));
    expect(linha(tabela, "leitura")).toContain(`| ${acerto(n.leitura - semTroca, n.leitura)} |`);
    // Each substitution at confidence 0.9 counts as a wrong replacement above the threshold.
    expect(tabela).toContain(`reading would replace text with a wrong term with confidence ≥ 0.8: ${semTroca} of ${n.leitura} (batch)`);
  });

  it("never substituting only solves items without terms and always choosing first gains no positional advantage", () => {
    const nunca = tabelaDoFiltro(decidir((item) => ({ ...certo(item), leitura: escolha("nenhum") })));
    expect(linha(nunca, "leitura")).toContain(`| ${acerto(semTroca, n.leitura)} |`);
    const primeira = tabelaDoFiltro(decidir((item, pedido) => (item.tipo === "leitura" ? { ...certo(item), leitura: escolha(Object.keys((pedido.perguntas.leitura as { criteria: Record<string, string> }).criteria)[0] as string) } : certo(item))));
    const acertosDaPrimeira = doTipo("leitura").filter((i) => opcoesDaLeitura(i.trecho, vocabulario)[0] === i.esperado).length;
    expect(acertosDaPrimeira / n.leitura).toBeLessThan(0.5);
    expect(linha(primeira, "leitura")).toContain(`| ${acerto(acertosDaPrimeira, n.leitura)} |`);
  });

  it("never marking background scores 50%, while always marking it counts as discarding real speech", () => {
    const nunca = tabelaDoFiltro(decidir((item) => ({ ...certo(item), fundo: noul(0.99) })));
    expect(linha(nunca, "fundo")).toContain(`| ${acerto(n.fundo / 2, n.fundo)} |`);
    expect(nunca).toContain(`caller speech flagged as background with confidence ≥ 0.8: 0 of ${n.fundo / 2} (batch)`);
    const tudo = tabelaDoFiltro(decidir((item) => ({ ...certo(item), fundo: noul(0.1) })));
    expect(linha(tudo, "fundo")).toContain(`| ${acerto(n.fundo / 2, n.fundo)} |`);
    expect(tudo).toContain(`caller speech flagged as background with confidence ≥ 0.8: ${n.fundo / 2} of ${n.fundo / 2} (batch), ${n.fundo / 2} of ${n.fundo / 2} (single).`);
    // The response 0.3 is wrong, with background confidence 0.7, but stays below the cutoff.
    const abaixo = tabelaDoFiltro(decidir((item) => ({ ...certo(item), fundo: noul(0.3) })));
    expect(abaixo).toContain(`caller speech flagged as background with confidence ≥ 0.8: 0 of ${n.fundo / 2} (batch)`);
  });

  it("counts a missing question or failed request as a failure outside correct and incorrect answers", () => {
    const lista = doTipo("terminou").slice(0, 2);
    const registros = decidir(certo, lista).get(1) as Registro[];
    registros[0] = { pedido: registros[0]?.pedido as PedidoDoFiltro, ms: 300, ok: false, motivo: "HTTP 500" };
    registros[1] = { pedido: registros[1]?.pedido as PedidoDoFiltro, ms: 100, ok: true, respostas: { fundo: noul(0.5) } };
    const tabela = tabelaDoFiltro(new Map([[1, registros]]));
    expect(linha(tabela, "terminou")).toContain("| 2 | 1/1 (100%) | 1/1 (100%) | 100 / 300 | 100 / 100 | 1× HTTP 500; 1× missing answer of the requested type for terminou |");
  });

  it("does not treat low-confidence reading as a wrong substitution and uses 0.5 for the yes threshold", () => {
    const leitura = itens.find((i) => i.id === "leitura-29") as ItemDoFiltro;
    expect(avaliar(leitura, escolha("Mendonça", 0.79))).toEqual({ acertou: false, pessoaComoFundo: false, trocaErrada: false });
    expect(avaliar(leitura, escolha("Mendonça", 0.8))).toEqual({ acertou: false, pessoaComoFundo: false, trocaErrada: true });
    expect(avaliar(leitura, { type: "choice", choice: "Mendonça", confidence: null, probabilities: { Mendonça: 0.85 } })?.trocaErrada).toBe(true);
    const terminou = itens.find((i) => i.id === "terminou-01") as ItemDoFiltro;
    expect(avaliar(terminou, noul(0.5))?.acertou).toBe(true);
    expect(avaliar(terminou, noul(0.49))?.acertou).toBe(false);
    expect(avaliar(terminou, escolha("nenhum"))).toBeNull();
  });
});
