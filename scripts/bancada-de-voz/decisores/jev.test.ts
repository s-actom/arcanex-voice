/**
 * Use a local HTTP stub for Jev on port 0 and no real key. Verify requests shared with Laya from
 * `filtro.ts`, zod response parsing, per-question scoring, the spend cap including overruns, and
 * key redaction.
 */
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { carregarConjunto, vocabularioDoConjunto } from "../conjunto";
import { carregarFiltro, pedidosDoFiltro, type ItemDoFiltro } from "../filtro";
import { Orcamento } from "../orcamento";
import type { Relogio } from "../tempo-real";
import { SOBRA_DE_TOKENS, corpoDoPedido, estimativaDoPedido, medirJev } from "./jev";

const CHAVE = "jev-chave-falsa-fedcba9876543210";

interface Recebido {
  autorizacao: string;
  corpo: { model: string; state: string; questions: Record<string, { type: string; instructions: string; criteria?: Record<string, string> }> };
}

const paradas: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(paradas.splice(0).map((p) => p()));
});

async function servidorFalso(responder: (r: Recebido, res: ServerResponse) => void): Promise<{ url: string; recebidos: Recebido[] }> {
  const recebidos: Recebido[] = [];
  const servidor = createServer((pedido: IncomingMessage, res) => {
    let corpo = "";
    pedido.on("data", (d: Buffer) => (corpo += d.toString()));
    pedido.on("end", () => {
      const r: Recebido = { autorizacao: pedido.headers.authorization ?? "", corpo: JSON.parse(corpo) as Recebido["corpo"] };
      recebidos.push(r);
      responder(r, res);
    });
  });
  servidor.listen(0, "127.0.0.1");
  await once(servidor, "listening");
  paradas.push(() => new Promise((resolve) => servidor.close(() => resolve())));
  return { url: `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/v1/systemone`, recebidos };
}

function json(res: ServerResponse, status: number, corpo: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(corpo));
}

/**
 * Return expected answers unless `errar` marks the item. In that case, return the wrong answer for
 * its question. Other questions in the grouped request receive 0.9.
 */
function jevCerto(itens: readonly ItemDoFiltro[], tokens: number | ((r: Recebido) => number) = 100, errar: (i: ItemDoFiltro) => boolean = () => false) {
  return (r: Recebido, res: ServerResponse): void => {
    const item = itens.find((i) => r.corpo.state.endsWith(i.trecho));
    const answers: Record<string, unknown> = {};
    for (const [nome, q] of Object.entries(r.corpo.questions)) {
      const doItem = item?.tipo === nome;
      const erra = doItem && item !== undefined && errar(item);
      if (q.type === "noul") {
        const sim = doItem ? item?.esperado === "pessoa" || item?.esperado === "terminou" : true;
        answers[nome] = { type: "noul", noul: (erra ? !sim : sim) ? 0.9 : 0.1 };
      } else {
        const opcoes = Object.keys(q.criteria ?? {});
        const certa = doItem ? (item?.esperado ?? "nenhum") : "nenhum";
        const errada = opcoes.find((o) => o !== certa) ?? "nenhum";
        answers[nome] = { type: "choice", choice: erra ? errada : certa, confidence: 0.9, probabilities: {} };
      }
    }
    json(res, 200, { model: "jev-1.14.0", answers, usage: { input_tokens: typeof tokens === "number" ? tokens : tokens(r), output_tokens: 3 } });
  };
}

/** The benchmark reserves one token per request body byte plus a fixed margin. */
const piorCaso = (r: Recebido): number => Buffer.byteLength(JSON.stringify(r.corpo)) + SOBRA_DE_TOKENS;
/** O pior caso de cada pedido do filtro, em US$. */
const estimativas = (lista: readonly ItemDoFiltro[]): number[] => pedidosDoFiltro(lista, vocabulario).map((p) => estimativaDoPedido(corpoDoPedido(p)));

function relogioFalso(): Relogio {
  let agora = 0;
  return { agora: () => (agora += 50), esperarAte: async () => {} };
}

const vocabulario = vocabularioDoConjunto(carregarConjunto());
const filtro = carregarFiltro(vocabulario).itens;
/** Dois itens de cada pergunta, com as duas respostas esperadas de cada uma. */
const itens = ["leitura-02", "leitura-29", "fundo-01", "fundo-13", "terminou-01", "terminou-13"].map((id) => filtro.find((i) => i.id === id) as ItemDoFiltro);
const linha = (tabela: string, pergunta: string): string => tabela.split("\n").find((l) => l.startsWith(`| 1 | ${pergunta} |`)) ?? "";

describe("medirJev", () => {
  it("sends the model and synthetic filter state and questions with the key in the header, then scores accuracy and cost", async () => {
    const s = await servidorFalso(jevCerto(itens));
    const orcamento = new Orcamento(1);
    const tabela = await medirJev(itens, vocabulario, orcamento, { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [1] });

    // 3 de aquecimento + 6 itens × (1 passada + 1 pergunta sozinha).
    expect(s.recebidos).toHaveLength(3 + 6 * 2);
    expect(s.recebidos.every((r) => r.autorizacao === `Bearer ${CHAVE}`)).toBe(true);
    const pedidos = pedidosDoFiltro(itens, vocabulario);
    expect(s.recebidos.slice(3).map((r) => JSON.stringify(r.corpo))).toEqual(pedidos.map((p) => corpoDoPedido(p)));
    const primeira = s.recebidos[3] as Recebido;
    expect(primeira.corpo.model).toBe("jev-latest");
    expect(primeira.corpo.state).toBe(`Agente: ${itens[0]?.agente}\nPessoa: ${itens[0]?.trecho}`);
    expect(Object.keys(primeira.corpo.questions)).toEqual(["fundo", "terminou", "leitura"]);
    expect(Object.keys((s.recebidos[4] as Recebido).corpo.questions)).toEqual(["leitura"]);
    // Send the key only in the header.
    expect(JSON.stringify(s.recebidos.map((r) => r.corpo))).not.toContain(CHAVE);

    expect(tabela).toContain("responding model: jev-1.14.0");
    for (const p of ["leitura", "fundo", "terminou"]) expect(linha(tabela, p)).toMatch(new RegExp(`^\\| 1 \\| ${p} \\| 2 \\| 2/2 \\(100%\\) \\| 2/2 \\(100%\\) \\| 50 / 50 \\| 50 / 50 \\| 0 \\|$`));
    expect(tabela).toContain("caller speech flagged as background with confidence ≥ 0.8: 0 of 1 (batch), 0 of 1 (single).");
    // 15 requests of 100 tokens at US$ 0.042 per million.
    expect(orcamento.porServico()).toEqual([["jev", expect.closeTo((15 * 100 * 0.042) / 1e6, 12)]]);
    expect(tabela).not.toContain(CHAVE);
  });

  it("conta a resposta errada como errada, em cada pergunta", async () => {
    // The fake misses the first of two items for each question.
    const erradas = new Set(["leitura-02", "fundo-01", "terminou-01"]);
    const s = await servidorFalso(jevCerto(itens, 100, (i) => erradas.has(i.id)));
    const tabela = await medirJev(itens, vocabulario, new Orcamento(1), { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [1] });
    for (const p of ["leitura", "fundo", "terminou"]) expect(linha(tabela, p)).toContain("| 1/2 (50%) | 1/2 (50%) |");
    // fundo-01 is caller speech. The stub marks it as background with confidence 0.9, which the
    // report counts separately as failure.
    expect(tabela).toContain("caller speech flagged as background with confidence ≥ 0.8: 1 of 1 (batch), 1 of 1 (single).");
    // leitura-02 receives a different term at confidence 0.9 and would substitute incorrectly.
    expect(tabela).toContain("reading would replace text with a wrong term with confidence ≥ 0.8: 1 of 2 (batch), 1 of 2 (single).");
  });

  it("counts rejected, malformed, or missing-question responses as failures with a reason", async () => {
    let n = 0;
    const s = await servidorFalso((r, res) => {
      n++;
      if (n <= 3) return jevCerto(itens)(r, res);
      if (n % 3 === 0) return json(res, 422, { detail: [{ loc: ["body"], msg: `chave ${CHAVE}` }] });
      if (n % 3 === 1) return json(res, 200, { model: "jev", answers: { fundo: { type: "noul", noul: 2 } }, usage: { input_tokens: 1, output_tokens: 0 } });
      return json(res, 200, { model: "jev", answers: {}, usage: { input_tokens: 1, output_tokens: 0 } });
    });
    const tabela = await medirJev(itens.slice(0, 2), vocabulario, new Orcamento(1), { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [1] });
    expect(tabela).toContain("HTTP 422");
    expect(tabela).toContain("response does not match the schema (answers.fundo.noul)");
    expect(tabela).toMatch(/missing answer of the requested type for (fundo|terminou|leitura)/);
    expect(linha(tabela, "leitura")).toContain("| — | — |");
    expect(tabela).not.toContain(CHAVE);
  });

  it("stops before exceeding the cap and reports spend", async () => {
    // The benchmark estimates a maximum usage of one token per byte of request body.
    const s = await servidorFalso(jevCerto(itens, piorCaso));
    // About 8 worst-case reservations fit. They cover warmup and part of the 1-call phase.
    const teto = 8.5 * Math.max(...estimativas(itens));
    const orcamento = new Orcamento(teto);
    const tabela = await medirJev(itens, vocabulario, orcamento, { url: s.url, chave: CHAVE, relogio: relogioFalso() });
    expect(s.recebidos.length).toBeGreaterThan(3);
    expect(s.recebidos.length).toBeLessThan(3 + 6 * 2 * 4);
    expect(orcamento.gasto).toBeLessThanOrEqual(teto);
    expect(orcamento.excesso).toBe(0);
    expect(tabela).toContain(`Jev: stopped at the budget cap (US$ ${orcamento.gasto.toFixed(4)} spent) before completion.`);
    expect(tabela).toContain(`Jev spend: US$ ${orcamento.gasto.toFixed(6)}`);
  });

  it("stops new requests after one exceeds its reservation and reports the overage", async () => {
    // The fifth request charges twice its worst-case reservation. The others cost 10 tokens.
    let n = 0;
    let excesso = 0;
    const s = await servidorFalso((r, res) => {
      n++;
      const tokens = n === 5 ? 2 * piorCaso(r) : 10;
      if (n === 5) excesso = (piorCaso(r) * 0.042) / 1e6;
      jevCerto(itens, tokens)(r, res);
    });
    const orcamento = new Orcamento(1);
    const tabela = await medirJev(itens, vocabulario, orcamento, { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [1] });
    // The US$ 1 cap is far away. An overage stops the run after the fifth request.
    expect(s.recebidos).toHaveLength(5);
    expect(orcamento.excesso).toBeCloseTo(excesso, 12);
    expect(tabela).toContain(`Jev: stopped because actual cost exceeded the worst-case reservation by US$ ${excesso.toFixed(8)} (US$ ${orcamento.gasto.toFixed(4)} spent) before completion.`);
  });

  it("with 3 requests in flight, an overage stops new work and the report waits for outstanding calls", async () => {
    let n = 0;
    const s = await servidorFalso((r, res) => {
      n++;
      const tokens = n === 6 ? 3 * piorCaso(r) : 10;
      setTimeout(() => jevCerto(itens, tokens)(r, res), 15);
    });
    const orcamento = new Orcamento(1);
    const tabela = await medirJev(itens, vocabulario, orcamento, { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [3] });
    const pedidos = s.recebidos.length;
    // Three warmups plus 3 initial in-flight requests. Request 6 exceeds its reservation, so only
    // outstanding calls finish.
    expect(pedidos).toBeGreaterThanOrEqual(6);
    expect(pedidos).toBeLessThanOrEqual(8);
    expect(orcamento.excesso).toBeGreaterThan(0);
    expect(tabela).toContain("stopped because actual cost exceeded the worst-case reservation");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(s.recebidos.length).toBe(pedidos);
    expect(tabela).toContain(`Jev spend: US$ ${orcamento.gasto.toFixed(6)}`);
  });

  it("with 3 concurrent calls, keeps spend under the cap and waits for all results before reporting", async () => {
    const s = await servidorFalso((r, res) => void setTimeout(() => jevCerto(itens, piorCaso)(r, res), 15));
    const e = estimativas(itens);
    // Warmup fits. The 3-call phase reaches the cap about 6 requests later.
    const teto = e.slice(0, 3).reduce((a, b) => a + b, 0) + 6.5 * Math.max(...e);
    const orcamento = new Orcamento(teto);
    const tabela = await medirJev(itens, vocabulario, orcamento, { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [3] });
    const pedidos = s.recebidos.length;
    const gasto = orcamento.gasto;
    expect(pedidos).toBeGreaterThan(3 + 3);
    expect(pedidos).toBeLessThan(3 + 3 * 6 * 2);
    expect(tabela).toContain("| 3 |");
    expect(tabela).toContain("Jev: stopped at the budget cap");
    expect(gasto).toBeLessThanOrEqual(teto);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(s.recebidos.length).toBe(pedidos);
    expect(orcamento.gasto).toBe(gasto);
    expect(tabela).toContain(`Jev spend: US$ ${gasto.toFixed(6)}`);
  });

  it("releases reservations on response and counts actual spend toward the cap", async () => {
    const s = await servidorFalso(jevCerto(itens, 10));
    const orcamento = new Orcamento(3 * Math.max(...estimativas(itens)));
    const tabela = await medirJev(itens, vocabulario, orcamento, { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [1] });
    expect(s.recebidos).toHaveLength(3 + 6 * 2);
    expect(tabela).not.toContain("stopped");
    expect(orcamento.gasto).toBeCloseTo((15 * 10 * 0.042) / 1e6, 12);
  });

  it("o pedido curto com a sobra fixa que o Jev cobra (medida em 15/11) cabe no pior caso: nada passa do reservado", async () => {
    // Observed overhead was about 300 tokens beyond the body. A 221-byte request used 304 tokens.
    const s = await servidorFalso(jevCerto(itens, (r) => Buffer.byteLength(JSON.stringify(r.corpo)) + 300));
    const orcamento = new Orcamento(1);
    const tabela = await medirJev(itens, vocabulario, orcamento, { url: s.url, chave: CHAVE, relogio: relogioFalso(), concorrencias: [1] });
    expect(s.recebidos).toHaveLength(3 + 6 * 2);
    expect(orcamento.excesso).toBe(0);
    expect(tabela).not.toContain("stopped");
  });

  it("without a key, reports no measurement and makes no requests", async () => {
    const s = await servidorFalso(jevCerto(itens));
    const anterior = process.env.JEV_API_KEY;
    delete process.env.JEV_API_KEY;
    try {
      expect(await medirJev(itens, vocabulario, new Orcamento(1), { url: s.url })).toBe("Jev: not measured (JEV_API_KEY is unset).");
    } finally {
      if (anterior !== undefined) process.env.JEV_API_KEY = anterior;
    }
    expect(s.recebidos).toHaveLength(0);
  });
});
