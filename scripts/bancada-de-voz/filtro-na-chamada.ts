/**
 * Measure the product speech filter on the filter dataset (R12, slice 6). Use the same
 * `deciders/jev.ts`, questions (`speech-filter.ts`), `state`, and 1 s deadline as calls, with
 * invented dataset text replacing caller speech.
 *
 * Report these measures in the PR:
 * - For items with a vocabulary term, count correct suggestions, no suggestion, and incorrect
 *   suggestions. For “nenhum” cases, count unchanged items, ignored suggestions below the
 *   threshold, and substitutions the filter would make.
 * - For the background flag, count real caller speech marked as background (a failure) and actual
 *   background marked as such.
 * - Record the “terminou” completion decision as an observation.
 * - Report p50 and p95 for requests with three questions and count decisions returned within 1 s.
 *
 * Run manually outside CI: `JEV_API_KEY=… npx tsx scripts/bancada-de-voz/filtro-na-chamada.ts`.
 * Use only synthetic text. In addition to decision 2’s US$ 1 cap, limit each run to US$ 0.05.
 * Reserve the worst-case cost of each request before sending. Redact the key using `semAsChaves`.
 */
import { fileURLToPath } from "node:url";
import jev, { JEV_PRICING } from "../../packages/voice-engine/src/deciders/jev";
import { DECISION_DEADLINE_MS, NO_TERM, readSpeechDecision, speechFilterQuestions, speechFilterState } from "../../packages/voice-engine/src/speech-filter";
import type { DecideInput, DecideResult } from "../../packages/voice-engine/src/types";
import { carregarConjunto, vocabularioDoConjunto } from "./conjunto";
import { carregarFiltro, type ItemDoFiltro } from "./filtro";
import { percentil } from "./metricas";
import { semAsChaves } from "./rodada";

export type Decidir = (input: DecideInput) => Promise<DecideResult>;

export interface Registro {
  item: ItemDoFiltro;
  resultado: DecideResult;
}

/**
 * Worst-case request cost, in microcents. Reserve one token per byte of the request body plus 1000
 * tokens of headroom, based on the November 15 measurement.
 */
export function piorCaso(input: DecideInput): number {
  const tokens = Buffer.byteLength(JSON.stringify(input)) + 1000;
  return Math.ceil(tokens * (JEV_PRICING.centsPerMillionInputTokens ?? 0));
}

/** Run at most `concorrencia` concurrent requests and stop before spending beyond the cap. */
export async function rodar(itens: readonly ItemDoFiltro[], vocabulario: readonly string[], decidir: Decidir, concorrencia: number, teto: { microcents: number; gasto: number }): Promise<{ registros: Registro[]; parou: boolean }> {
  const registros: Registro[] = [];
  const fila = [...itens];
  let parou = false;
  const trabalhar = async (): Promise<void> => {
    for (let item = fila.shift(); item; item = fila.shift()) {
      const input = { state: speechFilterState(item.agente, item.trecho), questions: speechFilterQuestions(item.trecho, vocabulario) };
      const reserva = piorCaso(input);
      if (teto.gasto + reserva > teto.microcents) {
        parou = true;
        return;
      }
      teto.gasto += reserva;
      const resultado = await decidir(input);
      teto.gasto += resultado.costMicrocents - reserva;
      registros.push({ item, resultado });
    }
  };
  await Promise.all(Array.from({ length: concorrencia }, trabalhar));
  return { registros, parou };
}

const fracao = (a: number, b: number): string => (b === 0 ? "—" : `${a}/${b} (${Math.round((100 * a) / b)} %)`);
const ms = (v: number | null): string => (v === null ? "—" : String(Math.round(v)));

/** Report one run using the product rule (`readSpeechDecision`, confidence threshold ≥ 0.8). */
export function tabela(registros: readonly Registro[], vocabulario: readonly string[]): string {
  const ok = registros.filter((r): r is Registro & { resultado: Extract<DecideResult, { ok: true }> } => r.resultado.ok);
  const lido = ok.map((r) => ({ item: r.item, leitura: readSpeechDecision(r.resultado.answers, vocabulario) }));
  const comTermo = lido.filter((r) => r.item.tipo === "leitura" && r.item.esperado !== NO_TERM);
  const semTermo = lido.filter((r) => r.item.tipo === "leitura" && r.item.esperado === NO_TERM);
  const sugestao = (r: (typeof lido)[number]): string | undefined => r.leitura.marks.suggestion?.term;
  const pessoas = lido.filter((r) => r.item.tipo === "fundo" && r.item.esperado === "pessoa");
  const fundos = lido.filter((r) => r.item.tipo === "fundo" && r.item.esperado === "fundo");
  const terminou = lido.filter((r) => r.item.tipo === "terminou");
  const acertouTerminou = terminou.filter((r) => ((r.leitura.finished ?? 0) >= 0.5 ? "terminou" : "pausa") === r.item.esperado);
  const latencias = registros.map((r) => r.resultado.latencyMs);
  const falhas = new Map<string, number>();
  for (const r of registros) if (!r.resultado.ok) falhas.set(r.resultado.failure, (falhas.get(r.resultado.failure) ?? 0) + 1);
  return [
    "| Metric | Result |",
    "|---|---|",
    `| Reading, items with a term: suggested the correct term (≥ 0.8) | ${fracao(comTermo.filter((r) => sugestao(r) === r.item.esperado).length, comTermo.length)} |`,
    `| Reading, items with a term: made no suggestion | ${fracao(comTermo.filter((r) => sugestao(r) === undefined).length, comTermo.length)} |`,
    `| Reading, items with a term: picked the correct term below the threshold | ${fracao(comTermo.filter((r) => sugestao(r) === undefined && r.leitura.reading?.choice === r.item.esperado).length, comTermo.length)} |`,
    `| Reading, items with a term: suggested the wrong term (≥ 0.8) | ${fracao(comTermo.filter((r) => sugestao(r) !== undefined && sugestao(r) !== r.item.esperado).length, comTermo.length)} |`,
    `| Reading, "no replacement": kept the transcript | ${fracao(semTermo.filter((r) => sugestao(r) === undefined).length, semTermo.length)} |`,
    `| Reading, "no replacement": picked a term below the threshold (no effect) | ${fracao(semTermo.filter((r) => sugestao(r) === undefined && r.leitura.reading?.choice !== NO_TERM).length, semTermo.length)} |`,
    `| Reading, "no replacement": would suggest a replacement (≥ 0.8) | ${fracao(semTermo.filter((r) => sugestao(r) !== undefined).length, semTermo.length)} |`,
    `| Background: caller speech flagged as background (≥ 0.8) | ${fracao(pessoas.filter((r) => r.leitura.marks.background).length, pessoas.length)} |`,
    `| Background: background speech flagged (≥ 0.8) | ${fracao(fundos.filter((r) => r.leitura.marks.background).length, fundos.length)} |`,
    `| End of turn (observed, threshold 0.5) | ${fracao(acertouTerminou.length, terminou.length)} |`,
    `| Three-question batch, p50 / p95 (ms) | ${ms(percentil(latencias, 50))} / ${ms(percentil(latencias, 95))} |`,
    `| On time (response within ${DECISION_DEADLINE_MS} ms) | ${fracao(ok.length, registros.length)} |`,
    `| Failures | ${[...falhas].map(([m, n]) => `${n}× ${m}`).join("; ") || "0"} |`,
  ].join("\n");
}

async function principal(): Promise<void> {
  const chave = process.env.JEV_API_KEY;
  const print = (linha = ""): void => void process.stdout.write(`${semAsChaves(linha)}\n`);
  if (!chave) return print("Jev: not measured (JEV_API_KEY is unset).");
  const vocabulario = vocabularioDoConjunto(carregarConjunto());
  const itens = carregarFiltro(vocabulario).itens;
  // US$ 0,05 = 5 centavos = 5 000 000 micro-centavos.
  const teto = { microcents: 5 * 1_000_000, gasto: 0 };
  const modelos = new Set<string>();
  const decidir: Decidir = async (input) => {
    const resultado = await jev.decide(chave, input, { timeoutMs: DECISION_DEADLINE_MS });
    modelos.add(resultado.model);
    return resultado;
  };
  // Warm the connection with three unmeasured requests, as in run 2.
  await rodar(itens.slice(0, 3), vocabulario, decidir, 1, teto);
  print(`Pricing: ${JEV_PRICING.source}, checked on ${JEV_PRICING.checkedOn}. ${itens.length} items with a ${DECISION_DEADLINE_MS} ms deadline per request.`);
  for (const concorrencia of [1, 3]) {
    const { registros, parou } = await rodar(itens, vocabulario, decidir, concorrencia, teto);
    print();
    print(`### ${concorrencia} concurrent calls`);
    print();
    print(tabela(registros, vocabulario));
    if (parou) print(`\nParou no teto da rodada before completion (${registros.length} of ${itens.length}).`);
  }
  print();
  print(`Responding model: ${[...modelos].join(", ")}. Run spend: US$ ${(teto.gasto / 1e8).toFixed(6)}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await principal();
