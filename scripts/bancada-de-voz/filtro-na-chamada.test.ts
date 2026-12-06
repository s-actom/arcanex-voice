import { describe, expect, it } from "vitest";
import type { DecideInput, DecideResult, DecisionAnswer } from "../../packages/voice-engine/src/types";
import type { ItemDoFiltro } from "./filtro";
import { piorCaso, rodar, tabela, type Decidir } from "./filtro-na-chamada";

const vocabulario = ["Melgaço", "Betim"];
const itens: ItemDoFiltro[] = [
  { id: "l1", tipo: "leitura", agente: "Cidade?", trecho: "moro em meu gasto", errado: "meu gasto", esperado: "Melgaço" },
  { id: "l2", tipo: "leitura", agente: "Cidade?", trecho: "moro em bet in", errado: "bet in", esperado: "Betim" },
  { id: "l3", tipo: "leitura", agente: "Cidade?", trecho: "moro em belo horizonte", esperado: "nenhum" },
  { id: "f1", tipo: "fundo", agente: "Cidade?", trecho: "em Betim", esperado: "pessoa" },
  { id: "f2", tipo: "fundo", agente: "Cidade?", trecho: "e agora a previsão do tempo", esperado: "fundo" },
  { id: "t1", tipo: "terminou", agente: "Cidade?", trecho: "moro em Betim", esperado: "terminou" },
];

const ok = (answers: Record<string, DecisionAnswer>, latencyMs = 200): DecideResult => ({ ok: true, answers, model: "falso", usage: {}, costCents: 0, costMicrocents: 10, latencyMs });
const choice = (c: string, confidence: number): DecisionAnswer => ({ kind: "choice", choice: c, probabilities: {}, confidence });
const noul = (value: number): DecisionAnswer => ({ kind: "noul", value });

/** The fake picks terms below the threshold and misclassifies one caller utterance as background speech. */
const falso: Decidir = async (input: DecideInput) => {
  const trecho = input.state.split("Caller: ")[1] ?? "";
  if (trecho === "moro em meu gasto") return ok({ background: noul(1), finished: noul(1), reading: choice("Melgaço", 0.9) });
  if (trecho === "moro em bet in") return ok({ background: noul(1), finished: noul(1), reading: choice("Betim", 0.7999) });
  if (trecho === "moro em belo horizonte") return ok({ background: noul(1), finished: noul(1), reading: choice("Betim", 0.5) });
  if (trecho === "em Betim") return ok({ background: noul(0.1), finished: noul(1), reading: choice("nenhum", 1) });
  if (trecho === "e agora a previsão do tempo") return { ok: false, failure: "late", status: null, model: "falso", usage: {}, costCents: 0, costMicrocents: 0, latencyMs: 1000 };
  return ok({ background: noul(1), finished: noul(0.9), reading: choice("nenhum", 1) });
};

describe("production speech filter benchmark", () => {
  it("counts vocabulary corrections, background speech, latency, and on-time responses", async () => {
    const { registros } = await rodar(itens, vocabulario, falso, 3, { microcents: 1e9, gasto: 0 });
    const saida = tabela(registros, vocabulario);
    expect(saida).toContain("| Reading, items with a term: suggested the correct term (≥ 0.8) | 1/2 (50 %) |");
    expect(saida).toContain("| Reading, items with a term: made no suggestion | 1/2 (50 %) |");
    expect(saida).toContain("| Reading, items with a term: picked the correct term below the threshold | 1/2 (50 %) |");
    expect(saida).toContain("| Reading, \"no replacement\": picked a term below the threshold (no effect) | 1/1 (100 %) |");
    expect(saida).toContain("| Background: caller speech flagged as background (≥ 0.8) | 1/1 (100 %) |");
    expect(saida).toContain("| On time (response within 1000 ms) | 5/6 (83 %) |");
    expect(saida).toContain("| Failures | 1× late |");
  });

  it("stops before exceeding the budget", async () => {
    const um = piorCaso({ state: "Agent: Cidade?\nCaller: moro em meu gasto", questions: {} });
    expect(um).toBeGreaterThan(0);
    const { registros, parou } = await rodar(itens, vocabulario, falso, 1, { microcents: 1, gasto: 0 });
    expect(registros).toEqual([]);
    expect(parou).toBe(true);
  });
});
