/**
 * Benchmark metrics include word error rate (WER), exact name matches, latency, and cost. Keep
 * normalization rules in `normalizacao.ts`.
 */
import { normalizar, numeroPresente, termoExato } from "./normalizacao";

/**
 * Word substitutions, insertions, and deletions needed to transform `referencia` into `hipotese`.
 */
export function distanciaDePalavras(referencia: readonly string[], hipotese: readonly string[]): number {
  let anterior = Array.from({ length: hipotese.length + 1 }, (_, j) => j);
  for (let i = 1; i <= referencia.length; i++) {
    const atual = [i];
    for (let j = 1; j <= hipotese.length; j++) {
      const troca = (anterior[j - 1] ?? 0) + (referencia[i - 1] === hipotese[j - 1] ? 0 : 1);
      atual.push(Math.min(troca, (anterior[j] ?? 0) + 1, (atual[j - 1] ?? 0) + 1));
    }
    anterior = atual;
  }
  return anterior[hipotese.length] ?? 0;
}

export interface MedidaDaFrase {
  /**
   * Reference word and edit counts after normalization. Group WER is total edits divided by total
   * reference words.
   */
  palavras: number;
  edicoes: number;
  /** Return null if the phrase has no marked name or number. */
  termosCertos: boolean | null;
}

export function medirFrase(referencia: string, transcricao: string, termos: readonly string[], numeros: readonly string[]): MedidaDaFrase {
  const ref = normalizar(referencia);
  const temTermo = termos.length + numeros.length > 0;
  return {
    palavras: ref.length,
    edicoes: distanciaDePalavras(ref, normalizar(transcricao)),
    termosCertos: temTermo ? termos.every((t) => termoExato(transcricao, t)) && numeros.every((n) => numeroPresente(transcricao, n)) : null,
  };
}

/** Nearest-rank percentile without interpolation. Return null for an empty list. */
export function percentil(valores: readonly number[], p: number): number | null {
  if (valores.length === 0) return null;
  const ordenados = [...valores].sort((a, b) => a - b);
  const indice = Math.min(ordenados.length - 1, Math.max(0, Math.ceil((p / 100) * ordenados.length) - 1));
  return ordenados[indice] ?? null;
}

/**
 * A measurement for one phrase, service, and line. Keep it in the temporary directory outside the
 * repository.
 */
export interface ResultadoBruto {
  servico: string;
  linha: "estreita" | "larga";
  vocabulario: boolean;
  fraseId: string;
  casos: readonly string[];
  voz: string;
  ruido: { tipo: string; snrDb: number } | null;
  medida: MedidaDaFrase;
  /** Time from speech onset to the first partial transcript. Return null if absent. */
  latenciaParcialMs: number | null;
  /** Time from speech end to the final transcript. Return null if the deadline expires first. */
  latenciaFinalMs: number | null;
  custoUsd: number;
  /**
   * Audio delivery timings. `atrasoMs` is actual send time minus audio duration.
   * `atrasoMaxPedacoMs` measures the latest chunk against its schedule. `atrasoMaxEsperaMs` is the
   * maximum clock delay while waiting for the final transcript. Above `LIMITE_FORA_DO_RITMO_MS`,
   * mark `foraDoRitmo`.
   */
  envio: { bytes: number; duracaoMs: number; atrasoMs: number; atrasoMaxPedacoMs: number; atrasoMaxEsperaMs: number };
  /**
   * The item fell off realtime pace. Include its WER and omit its latency and missing-final status.
   */
  foraDoRitmo: boolean;
  /**
   * Keep transcripts and service errors in the raw temporary file. The report table excludes them.
   */
  transcricao?: string;
  erro?: string | null;
}

export interface LinhaDaTabela {
  servico: string;
  linha: string;
  vocabulario: boolean;
  caso: string;
  frases: number;
  wer: number | null;
  acertoEmNomes: number | null;
  frasesComTermo: number;
  parcialP50: number | null;
  parcialP95: number | null;
  finalP50: number | null;
  finalP95: number | null;
  semFinal: number;
  foraDoRitmo: number;
  custoUsd: number;
}

function agregar(resultados: readonly ResultadoBruto[], base: Omit<LinhaDaTabela, "frases" | "wer" | "acertoEmNomes" | "frasesComTermo" | "parcialP50" | "parcialP95" | "finalP50" | "finalP95" | "semFinal" | "foraDoRitmo" | "custoUsd">): LinhaDaTabela {
  const palavras = resultados.reduce((s, r) => s + r.medida.palavras, 0);
  const edicoes = resultados.reduce((s, r) => s + r.medida.edicoes, 0);
  const comTermo = resultados.filter((r) => r.medida.termosCertos !== null);
  // Only use on-pace measurements for latency. Count the others separately.
  const noRitmo = resultados.filter((r) => !r.foraDoRitmo);
  const parciais = noRitmo.flatMap((r) => (r.latenciaParcialMs === null ? [] : [r.latenciaParcialMs]));
  const finais = noRitmo.flatMap((r) => (r.latenciaFinalMs === null ? [] : [r.latenciaFinalMs]));
  return {
    ...base,
    frases: resultados.length,
    wer: palavras > 0 ? edicoes / palavras : null,
    acertoEmNomes: comTermo.length > 0 ? comTermo.filter((r) => r.medida.termosCertos).length / comTermo.length : null,
    frasesComTermo: comTermo.length,
    parcialP50: percentil(parciais, 50),
    parcialP95: percentil(parciais, 95),
    finalP50: percentil(finais, 50),
    finalP95: percentil(finais, 95),
    semFinal: noRitmo.length - finais.length,
    foraDoRitmo: resultados.length - noRitmo.length,
    custoUsd: resultados.reduce((s, r) => s + r.custoUsd, 0),
  };
}

/** The case label in the table. Group noise by type and level and speech by voice. */
function casosDoResultado(r: ResultadoBruto): string[] {
  const casos = r.casos.filter((c) => c !== "ruido" && c !== "sotaque");
  if (r.ruido) return [`ruído ${r.ruido.tipo} ${r.ruido.snrDb} dB`];
  if (r.casos.includes("sotaque")) casos.push(`voz ${r.voz}`);
  return casos;
}

/**
 * Break down results by service, line, vocabulary setting, and case. Include an “all” row for each
 * group.
 */
export function tabelar(resultados: readonly ResultadoBruto[]): LinhaDaTabela[] {
  const grupos = new Map<string, ResultadoBruto[]>();
  for (const r of resultados) {
    const chave = JSON.stringify([r.servico, r.linha, r.vocabulario]);
    grupos.set(chave, [...(grupos.get(chave) ?? []), r]);
  }
  const linhas: LinhaDaTabela[] = [];
  for (const doGrupo of grupos.values()) {
    const primeiro = doGrupo[0];
    if (!primeiro) continue;
    const base = { servico: primeiro.servico, linha: primeiro.linha, vocabulario: primeiro.vocabulario };
    linhas.push(agregar(doGrupo, { ...base, caso: "todos" }));
    const porCaso = new Map<string, ResultadoBruto[]>();
    for (const r of doGrupo) for (const caso of casosDoResultado(r)) porCaso.set(caso, [...(porCaso.get(caso) ?? []), r]);
    for (const [caso, doCaso] of [...porCaso.entries()].sort(([a], [b]) => a.localeCompare(b))) linhas.push(agregar(doCaso, { ...base, caso }));
  }
  return linhas;
}

const pct = (v: number | null): string => (v === null ? "—" : `${(v * 100).toFixed(1)} %`);
const ms = (v: number | null): string => (v === null ? "—" : `${Math.round(v)}`);

/**
 * Markdown results table for the measurement section. Include aggregate counts and exclude speech
 * text.
 */
export function tabelaEmMarkdown(linhas: readonly LinhaDaTabela[]): string {
  const cabecalho = "| Service | Line | Vocabulary | Case | Utterances | WER | Name accuracy (utterances) | Partial p50/p95 (ms) | Final p50/p95 (ms) | No final result | Off schedule | Cost (US$) |";
  const separador = "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|";
  const corpo = linhas.map(
    (l) =>
      `| ${l.servico} | ${l.linha} | ${l.vocabulario ? "on" : "off"} | ${l.caso} | ${l.frases} | ${pct(l.wer)} | ${pct(l.acertoEmNomes)} (${l.frasesComTermo}) | ${ms(l.parcialP50)} / ${ms(l.parcialP95)} | ${ms(l.finalP50)} / ${ms(l.finalP95)} | ${l.semFinal} | ${l.foraDoRitmo} | ${l.custoUsd.toFixed(4)} |`,
  );
  return [cabecalho, separador, ...corpo].join("\n");
}
