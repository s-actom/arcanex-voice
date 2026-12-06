/**
 * Noise reduction benchmark at 8 kHz (DESA-24, slice 4,
 * docs/specs/2026-11-14-ambiente-barulhento.md, section 5 on noise reduction before the provider).
 * All candidates run in the benchmark outside the product audio path.
 *
 *   pnpm exec tsx scripts/bancada-de-voz/reducao-de-ruido.ts [--candidatos rnnoise,deepfilternet-fluxo,deepfilternet] [--frases 12]
 *
 * Slice 4b adds per-frame loss for the quietest quarter of 20 ms speech frames, quiet speech under
 * construction noise, music, and conversation at 15, 5, and 0 dB, and streaming CPU time. Give the
 * candidate one 20 ms chunk at a time and time each chunk with its two sample-rate conversions.
 * SpeexDSP is excluded unless requested explicitly.
 *
 * Run `reducao_de_ruido.py` outside CI and the product in a separate virtual environment outside
 * the repository (`BANCADA_REDUCAO_PYTHON`). Follow the README in this directory for installation.
 * Metrics live in `regua-da-reducao.ts`. Keep audio and raw results in a temporary directory and
 * print only the aggregate tables. The benchmark requires no provider key.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { resample } from "../../packages/voice-engine/src/resample";
import { amostras, misturar, paraPcm16, regiaoDaFala } from "./audio";
import { carregarConjunto } from "./conjunto";
import { TAXA_DA_PONTE, passarPelaLinha } from "./linhas";
import {
  LIMITE_PERDA_DB,
  PARTE_MAIS_FRACA,
  PICOS_DA_FALA_BAIXA_DB,
  QUADRO_COM_FALA_DB,
  QUADRO_MS,
  mediaEP99,
  medirPorQuadro,
  medirSobRuido,
  escalarAoPico,
  quadrosMaisFracos,
  razaoDeEnergiaDb,
  reprovaNaFalaBaixa,
  type Trecho,
} from "./regua-da-reducao";
import { NIVEIS_DB, TIPOS_DE_RUIDO, musica, obra, sorteio, type TipoDeRuido } from "./ruido";
import { TAXA_LARGA, conversaDeFundo, pastaTemporaria, sintetizar, vozPorId, VOZ_PADRAO } from "./voz";

const AJUDANTE = fileURLToPath(new URL("./reducao_de_ruido.py", import.meta.url));
const print = (linha = ""): void => void process.stdout.write(`${linha}\n`);

/**
 * Play noise or silence before speech. Exclude the first second because the candidate uses it to
 * adapt.
 */
const ANTES_S = 2.5;
const DEPOIS_S = 1.5;
const ADAPTACAO_S = 1;
/**
 * Leave a gap between speech and the noise-only sample so the speech tail does not count as noise.
 */
const FOLGA_S = 0.15;
/** Maximum delay considered by the correlation search. */
const ATRASO_MAXIMO_S = 0.2;

/** Each candidate's license and source as checked on the date shown. */
const FONTES: Record<string, { licenca: string; fonte: string; conferidoEm: string }> = {
  speexdsp: {
    licenca: "SpeexDSP: BSD 3-Clause (Xiph.Org, COPYING). The `speexdsp-ns` binding repository says Apache 2.0. PyPI says BSD.",
    fonte: "https://github.com/xiph/speexdsp · https://github.com/TeaPoly/speexdsp-ns-python",
    conferidoEm: "2026-11-15",
  },
  rnnoise: {
    licenca: "RNNoise: BSD 3-Clause (COPYING, including the model). The `pyrnnoise` binding uses Apache 2.0.",
    fonte: "https://github.com/xiph/rnnoise · https://github.com/pengzhendong/pyrnnoise",
    conferidoEm: "2026-11-15",
  },
  deepfilternet: {
    licenca: "MIT or Apache 2.0 for the code and weights (README, LICENSE-MIT, LICENSE-APACHE)",
    fonte: "https://github.com/Rikorose/DeepFilterNet",
    conferidoEm: "2026-11-15",
  },
  "deepfilternet-fluxo": {
    licenca: "MIT or Apache 2.0. The LADSPA plugin ships from the same repository with the low-latency DeepFilterNet3 weights.",
    fonte: "https://github.com/Rikorose/DeepFilterNet/releases/tag/v0.5.6 · ladspa/",
    conferidoEm: "2026-11-15",
  },
};

const CANDIDATOS = ["speexdsp", "rnnoise", "deepfilternet", "deepfilternet-fluxo"] as const;
const ROTULOS: Record<string, string> = {
  deepfilternet: "deepfilternet (torch, whole audio)",
  "deepfilternet-fluxo": "deepfilternet-fluxo (streaming plugin)",
};
/**
 * SpeexDSP was dropped in slice 4b because it clipped weak syllables and removed little noise. Run
 * it only on request.
 */
const PADRAO = ["rnnoise", "deepfilternet-fluxo", "deepfilternet"];
/** The bridge’s chunk size. A streaming candidate processes one chunk at a time. */
const PEDACO_S = QUADRO_MS / 1000;

/**
 * The streaming lookahead for `resample` from `packages/voice-engine/src/resample.ts` would be half
 * the kernel width, or `ceil(4 / corte)` input samples at a cutoff of 45% of the lower sample rate.
 * The implementation currently resamples each chunk independently without future samples. A
 * streaming implementation would wait that long per conversion.
 */
function lookaheadDaConversaoMs(deHz: number, paraHz: number): number {
  const corte = (0.45 * Math.min(deHz, paraHz)) / deHz;
  return (Math.ceil(4 / corte) / deHz) * 1000;
}

interface Lentidao {
  avisos: number;
  refeitos: number;
  semPassar: number;
}
const SEM_LENTIDAO: Lentidao = { avisos: 0, refeitos: 0, semPassar: 0 };

/** Elapsed time for a 20 ms streaming chunk includes candidate processing and both resamples. */
interface TempoDoPedaco {
  relogioS: number;
  cpuS: number;
}

interface Processado {
  saida: Float64Array;
  cpuS: number;
  /** Streaming only: one result per 20 ms chunk, excluding the gap between plugin clips. */
  pedacos?: TempoDoPedaco[];
}

interface Filtro {
  id: string;
  rotulo: string;
  versao: string;
  taxaHz: number;
  quadro: number;
  lookahead: number;
  /** Receive audio one 20 ms chunk at a time and preserve state between chunks. */
  fluxo: boolean;
  processar(x8k: Float64Array): Promise<Processado>;
  /**
   * Processing-too-slow warnings so far. DeepFilterNet’s plugin raises its own delay when warning,
   * so retry affected audio (`refeitos`). `semPassar` counts clips that never completed an attempt
   * without warnings.
   */
  lentidoes(): Lentidao;
  encerrar(): void;
}

function cpuDoNodeS(antes: NodeJS.CpuUsage): number {
  const d = process.cpuUsage(antes);
  return (d.user + d.system) / 1e6;
}

/** Wall and Node process CPU time of a synchronous call. */
function cronometrar<T>(f: () => T): { valor: T; relogioS: number; cpuS: number } {
  const r0 = performance.now();
  const c0 = process.cpuUsage();
  const valor = f();
  return { valor, relogioS: (performance.now() - r0) / 1000, cpuS: cpuDoNodeS(c0) };
}

/**
 * Time the production `resample` conversions one 20 ms chunk at a time, from 8 kHz to candidate
 * rate and back. Use whole-clip resampling for the measured signal, as in slice 4.
 */
function conversoesPorPedaco(x8k: Float64Array, saidaNaTaxa: Buffer, taxaHz: number): TempoDoPedaco[] {
  const n8 = Math.round(TAXA_DA_PONTE * PEDACO_S);
  const nTaxa = Math.round(taxaHz * PEDACO_S);
  const tempos: TempoDoPedaco[] = [];
  for (let i = 0, k = 0; i < x8k.length; i += n8, k++) {
    const pedaco = paraPcm16(x8k.subarray(i, i + n8));
    const subida = cronometrar(() => resample(pedaco, TAXA_DA_PONTE, taxaHz));
    const volta = saidaNaTaxa.subarray(k * nTaxa * 2, (k + 1) * nTaxa * 2);
    const descida = cronometrar(() => (volta.length > 0 ? resample(volta, taxaHz, TAXA_DA_PONTE) : volta));
    tempos.push({ relogioS: subida.relogioS + descida.relogioS, cpuS: subida.cpuS + descida.cpuS });
  }
  return tempos;
}

/**
 * Resample from 8 kHz to the candidate’s rate and back to 8 kHz using the product’s `resample`.
 * Include CPU time for the conversions.
 */
async function porConversoes(
  x8k: Float64Array,
  taxaHz: number,
  nucleo: (pcm: Buffer) => Promise<{ pcm: Buffer; cpuS: number; pedacos?: TempoDoPedaco[] }>,
): Promise<Processado> {
  let cpu = 0;
  let marca = process.cpuUsage();
  const subida = taxaHz === TAXA_DA_PONTE ? paraPcm16(x8k) : resample(paraPcm16(x8k), TAXA_DA_PONTE, taxaHz);
  cpu += cpuDoNodeS(marca);
  const r = await nucleo(subida);
  cpu += r.cpuS;
  marca = process.cpuUsage();
  const descida = taxaHz === TAXA_DA_PONTE ? r.pcm : resample(r.pcm, taxaHz, TAXA_DA_PONTE);
  cpu += cpuDoNodeS(marca);
  const saida = amostras(descida).subarray(0, x8k.length);
  if (!r.pedacos) return { saida, cpuS: cpu };
  const conversoes = taxaHz === TAXA_DA_PONTE ? null : conversoesPorPedaco(x8k, r.pcm, taxaHz);
  // Retried audio concatenates chunks from each attempt. Add each conversion cost to the matching
  // chunk in each attempt.
  if (conversoes && r.pedacos.length % conversoes.length !== 0) throw new Error(`chunk counts differ (${conversoes.length} conversions, ${r.pedacos.length} candidate chunks)`);
  return {
    saida,
    cpuS: cpu,
    pedacos: r.pedacos.map((p, i) => {
      const c = conversoes?.[i % conversoes.length];
      return { relogioS: p.relogioS + (c?.relogioS ?? 0), cpuS: p.cpuS + (c?.cpuS ?? 0) };
    }),
  };
}

/**
 * Compare an untouched signal and a signal with only the two resamples required by RNNoise and
 * DeepFilterNet.
 */
function controle(id: "nenhum" | "conversoes"): Filtro {
  const taxaHz = id === "nenhum" ? TAXA_DA_PONTE : 48000;
  return {
    id,
    rotulo: id === "nenhum" ? "control: no noise reduction" : "control: 8→48→8 kHz only",
    versao: "—",
    taxaHz,
    quadro: 0,
    lookahead: 0,
    fluxo: id === "conversoes",
    lentidoes: () => SEM_LENTIDAO,
    processar: (x) =>
      porConversoes(x, taxaHz, async (pcm) => {
        if (id === "nenhum") return { pcm, cpuS: 0 };
        const nTaxa = Math.round(taxaHz * PEDACO_S);
        return { pcm, cpuS: 0, pedacos: Array.from({ length: Math.ceil(pcm.length / 2 / nTaxa) }, () => ({ relogioS: 0, cpuS: 0 })) };
      }),
    encerrar: () => {},
  };
}

async function abrirCandidato(id: string, python: string): Promise<Filtro | { naoInstalou: string }> {
  const filho: ChildProcessWithoutNullStreams = spawn(python, ["-I", AJUDANTE, id], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1" } });
  let stderr = "";
  const lentidao: Lentidao = { ...SEM_LENTIDAO };
  filho.stderr.on("data", (d: Buffer) => void (stderr = (stderr + d.toString()).slice(-2000)));
  const linhas: Interface = createInterface({ input: filho.stdout });
  const fila: ((linha: string) => void)[] = [];
  const pendentes: string[] = [];
  linhas.on("line", (l) => {
    const f = fila.shift();
    if (f) f(l);
    else pendentes.push(l);
  });
  const proxima = (): Promise<string> =>
    new Promise((resolve, reject) => {
      const p = pendentes.shift();
      if (p !== undefined) return resolve(p);
      const saiu = (codigo: number | null) => reject(new Error(`reducao_de_ruido.py ${id} exited with code ${codigo}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`));
      filho.once("exit", saiu);
      fila.push((l) => {
        filho.off("exit", saiu);
        resolve(l);
      });
    });
  let primeira: { tipo: string; taxa?: number; quadro?: number; lookahead?: number; versao?: string; motivo?: string; fluxo?: boolean };
  try {
    primeira = JSON.parse(await proxima());
  } catch (erro) {
    return { naoInstalou: (erro as Error).message };
  }
  if (primeira.tipo !== "pronto") {
    filho.stdin.end();
    return { naoInstalou: primeira.motivo ?? "reason unknown" };
  }
  const taxaHz = primeira.taxa ?? 0;
  const fluxo = primeira.fluxo === true;
  const pedaco = Math.round(taxaHz * PEDACO_S);
  let contador = 0;
  return {
    id,
    rotulo: ROTULOS[id] ?? id,
    versao: primeira.versao ?? "?",
    taxaHz,
    quadro: primeira.quadro ?? 0,
    lookahead: primeira.lookahead ?? 0,
    fluxo,
    processar: (x) =>
      porConversoes(x, taxaHz, async (pcm) => {
        const pedido = `i${++contador}`;
        filho.stdin.write(`${JSON.stringify({ id: pedido, b64: pcm.toString("base64"), ...(fluxo ? { pedaco } : {}) })}\n`);
        const resposta = JSON.parse(await proxima()) as {
          id: string;
          b64: string;
          cpu_s: number;
          pedacos?: [number, number][];
          erro?: string;
          lentidoes?: number;
          refeitos?: number;
          sem_aviso?: boolean;
        };
        if (resposta.erro) throw new Error(`reducao_de_ruido.py ${id}: ${resposta.erro}`);
        lentidao.avisos += resposta.lentidoes ?? 0;
        lentidao.refeitos += resposta.refeitos ?? 0;
        if (resposta.sem_aviso === false) lentidao.semPassar++;
        if (resposta.id !== pedido) throw new Error(`response arrived out of order (ID ${resposta.id})`);
        // For a clip retried after slow processing, include every chunk from every full attempt.
        const porTentativa = Math.ceil(pcm.length / 2 / pedaco);
        if (fluxo && !(resposta.pedacos?.length && resposta.pedacos.length % porTentativa === 0)) throw new Error(`${id}: the candidate did not return per-chunk timings`);
        // For streaming CPU time, sum chunk times and exclude gaps between plugin clips.
        const pedacos = resposta.pedacos?.map(([relogioS, cpuS]) => ({ relogioS, cpuS }));
        return { pcm: Buffer.from(resposta.b64, "base64"), cpuS: pedacos ? pedacos.reduce((a, p) => a + p.cpuS, 0) : resposta.cpu_s, pedacos };
      }),
    lentidoes: () => ({ ...lentidao }),
    encerrar: () => filho.stdin.end(),
  };
}

interface Item {
  n: number;
  voz8k: Float64Array;
  fala: Trecho;
  /** The mix and measured ratio for each noise type and level. */
  misturas: { tipo: TipoDeRuido; snrDb: number; snrMedidoDb: number; mistura: Float64Array }[];
  /** An 8 kHz noise track of each type to mix with quiet speech in slice 4b. */
  ruidos: Record<TipoDeRuido, Float64Array>;
}

function para8k(x16k: Float64Array): Float64Array {
  return amostras(passarPelaLinha(paraPcm16(x16k), "estreita", { taxaHz: TAXA_DA_PONTE, mulaw: false }));
}

async function montarItens(nFrases: number, pasta: string): Promise<Item[]> {
  const frases = carregarConjunto().frases.slice(0, nFrases);
  const itens: Item[] = [];
  let conversa: Float64Array | null = null;
  for (const [n, frase] of frases.entries()) {
    const sintetica = await sintetizar(frase.texto, vozPorId(VOZ_PADRAO), pasta);
    const total = Math.round(ANTES_S * TAXA_LARGA) + sintetica.length + Math.round(DEPOIS_S * TAXA_LARGA);
    const limpa16k = new Float64Array(total);
    limpa16k.set(sintetica, Math.round(ANTES_S * TAXA_LARGA));
    const voz8k = para8k(limpa16k);
    const fala = regiaoDaFala(voz8k, TAXA_DA_PONTE);
    const misturas: Item["misturas"] = [];
    const ruidos = {} as Item["ruidos"];
    for (const tipo of TIPOS_DE_RUIDO) {
      let ruido16k: Float64Array;
      if (tipo === "obra") ruido16k = obra(total, TAXA_LARGA, 100 + n);
      else if (tipo === "musica") ruido16k = musica(total, TAXA_LARGA, 200 + n);
      else {
        conversa ??= await conversaDeFundo(TAXA_LARGA * 30, pasta);
        const c = conversa;
        const inicio = Math.floor(sorteio(300 + n)() * c.length);
        ruido16k = Float64Array.from({ length: total }, (_, i) => c[(inicio + i) % c.length] ?? 0);
      }
      const ruido8k = para8k(ruido16k);
      ruidos[tipo] = ruido8k;
      for (const snrDb of NIVEIS_DB) {
        const { mistura, snrMedidoDb } = misturar(voz8k, ruido8k, snrDb, fala);
        misturas.push({ tipo, snrDb, snrMedidoDb, mistura });
      }
    }
    itens.push({ n, voz8k, fala, misturas, ruidos });
  }
  return itens;
}

/** Select noise-only intervals after adaptation and before speech, and after speech ends. */
function trechosDeRuido(item: Item): Trecho[] {
  const taxa = TAXA_DA_PONTE;
  const folga = Math.round(FOLGA_S * taxa);
  const atraso = Math.round(ATRASO_MAXIMO_S * taxa);
  return [
    { inicio: Math.round(ADAPTACAO_S * taxa), fim: item.fala.inicio - folga },
    { inicio: item.fala.fim + folga, fim: item.voz8k.length - atraso },
  ].filter((t) => t.fim - t.inicio > taxa / 10);
}

interface Resultado {
  id: string;
  rotulo: string;
  versao: string;
  naoInstalou?: string;
  quadroMs?: number;
  correlacaoMs?: number;
  lookaheadMs?: number;
  conversoesMs?: number;
  atrasoMs?: number;
  /**
   * Single-core CPU time per second of audio, summed across all calls (chunk by chunk for
   * streaming).
   */
  cpuPorSegundo?: number;
  /** Per quiet-speech level, report the mean and worst whole-phrase speech loss in dB (slice 4). */
  falaBaixa?: { picoDb: number; mediaDb: number; piorDb: number }[];
  /**
   * Per quiet-speech level, report the mean and worst per-frame speech loss in dB, plus the
   * fraction of silent frames (slice 4b).
   */
  porQuadro?: { picoDb: number; mediaDb: number; piorDb: number; calados: number; semCaladosDb: number }[];
  /** Clean per-frame benchmark threshold: mean speech loss exceeds 1 dB at some level. */
  reprova?: boolean;
  /** Per-frame speech loss in dB for each quiet-speech level, noise type, and ratio. */
  sobRuido?: { picoDb: number; tipo: TipoDeRuido; snrDb: number; mediaDb: number; piorDb: number; calados: number; semCaladosDb: number }[];
  /** Any noisy case with mean speech loss over 1 dB. */
  reprovaSobRuido?: boolean;
  /** Average noise reduction in dB in the noise-only intervals for each noise type and level. */
  reducao?: { tipo: TipoDeRuido; snrDb: number; reducaoDb: number }[];
  /**
   * For streaming, time each 20 ms chunk separately in milliseconds and report single-core CPU time
   * per second of audio.
   */
  fluxo?: { lentidao: Lentidao; pedacos: number; relogioMs: { media: number; p99: number }; cpuMs: { media: number; p99: number }; cpuPorSegundo: number };
}

const media = (v: readonly number[]): number => v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);
const mediana = (v: readonly number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
/** Average numeric results only. A fully silenced phrase has no mean over frames with speech. */
const mediaDosNumeros = (v: readonly number[]): number => {
  const n = v.filter(Number.isFinite);
  return n.length ? media(n) : Number.NaN;
};
const resumo = (v: readonly number[]): { mediaDb: number; piorDb: number } => ({ mediaDb: media(v), piorDb: Math.max(...v) });

async function medir(filtro: Filtro, itens: readonly Item[]): Promise<Resultado> {
  let cpuS = 0;
  let audioS = 0;
  const pedacos: TempoDoPedaco[] = [];
  const processar = async (x: Float64Array): Promise<Float64Array> => {
    const r = await filtro.processar(x);
    cpuS += r.cpuS;
    audioS += x.length / TAXA_DA_PONTE;
    if (filtro.fluxo) {
      if (!r.pedacos) throw new Error(`${filtro.id}: streaming result has no per-chunk timings`);
      pedacos.push(...r.pedacos);
    }
    return r.saida;
  };
  const maximo = Math.round(ATRASO_MAXIMO_S * TAXA_DA_PONTE);
  const perdasFrase: number[][] = PICOS_DA_FALA_BAIXA_DB.map(() => []);
  const perdasQuadro: number[][] = PICOS_DA_FALA_BAIXA_DB.map(() => []);
  const caladosQuadro: number[][] = PICOS_DA_FALA_BAIXA_DB.map(() => []);
  const semCaladosQuadro: number[][] = PICOS_DA_FALA_BAIXA_DB.map(() => []);
  const atrasos: number[] = [];
  /** Measure delay for each quiet, noise-free phrase and level to align its noisy counterpart. */
  const atrasoDaFrase = new Map<string, number>();
  for (const item of itens) {
    const r = await medirPorQuadro(item.voz8k, item.fala, TAXA_DA_PONTE, processar, maximo);
    r.perdasFraseDb.forEach((p, i) => perdasFrase[i]?.push(p));
    r.perdasDb.forEach((p, i) => perdasQuadro[i]?.push(p));
    r.calados.forEach((c, i) => caladosQuadro[i]?.push(c));
    r.semCaladosDb.forEach((c, i) => semCaladosQuadro[i]?.push(c));
    r.atrasos.forEach((a, i) => atrasoDaFrase.set(`${item.n}:${PICOS_DA_FALA_BAIXA_DB[i]}`, a));
    atrasos.push(...r.atrasos);
  }
  const atraso = mediana(atrasos);
  const reducao: NonNullable<Resultado["reducao"]> = [];
  for (const tipo of TIPOS_DE_RUIDO) {
    for (const snrDb of NIVEIS_DB) {
      const valores: number[] = [];
      for (const item of itens) {
        const m = item.misturas.find((x) => x.tipo === tipo && x.snrDb === snrDb);
        if (!m) continue;
        const saida = await processar(m.mistura);
        valores.push(razaoDeEnergiaDb(m.mistura, saida, trechosDeRuido(item), atraso));
      }
      reducao.push({ tipo, snrDb, reducaoDb: media(valores) });
    }
  }
  const sobRuido: NonNullable<Resultado["sobRuido"]> = [];
  for (const picoDb of PICOS_DA_FALA_BAIXA_DB) {
    for (const tipo of TIPOS_DE_RUIDO) {
      for (const snrDb of NIVEIS_DB) {
        const valores: number[] = [];
        const calados: number[] = [];
        const semCalados: number[] = [];
        for (const item of itens) {
          const vozNoNivel = escalarAoPico(item.voz8k, picoDb);
          const { ruidoNoNivel, escala } = misturar(vozNoNivel, item.ruidos[tipo], snrDb, item.fala);
          // `misturar` lowers speech and noise together on clipping, which would invalidate clean
          // speech as a reference. Also process speech with the noise polarity reversed, which
          // avoids clipping.
          const estoura = vozNoNivel.some((v, i) => Math.abs(v - (ruidoNoNivel[i] ?? 0)) > 30000);
          if (escala !== 1 || estoura) throw new Error(`the mix clipped (utterance ${item.n}, ${tipo}, ${snrDb} dB)`);
          const atrasoDoItem = atrasoDaFrase.get(`${item.n}:${picoDb}`) ?? atraso;
          const r = await medirSobRuido(vozNoNivel, ruidoNoNivel, quadrosMaisFracos(item.voz8k, item.fala, TAXA_DA_PONTE), atrasoDoItem, processar);
          valores.push(r.mediaDb);
          calados.push(r.calados);
          semCalados.push(r.semCaladosDb);
        }
        sobRuido.push({ picoDb, tipo, snrDb, ...resumo(valores), calados: media(calados), semCaladosDb: mediaDosNumeros(semCalados) });
      }
    }
  }
  const quadroMs = filtro.quadro ? (filtro.quadro / filtro.taxaHz) * 1000 : 0;
  const correlacaoMs = (atraso / TAXA_DA_PONTE) * 1000;
  const lookaheadMs = (filtro.lookahead / filtro.taxaHz) * 1000;
  const conversoesMs = filtro.taxaHz === TAXA_DA_PONTE ? 0 : lookaheadDaConversaoMs(TAXA_DA_PONTE, filtro.taxaHz) + lookaheadDaConversaoMs(filtro.taxaHz, TAXA_DA_PONTE);
  const falaBaixa = PICOS_DA_FALA_BAIXA_DB.map((picoDb, i) => ({ picoDb, ...resumo(perdasFrase[i] ?? []) }));
  const porQuadro = PICOS_DA_FALA_BAIXA_DB.map((picoDb, i) => ({
    picoDb,
    ...resumo(perdasQuadro[i] ?? []),
    calados: media(caladosQuadro[i] ?? []),
    semCaladosDb: mediaDosNumeros(semCaladosQuadro[i] ?? []),
  }));
  const fluxo: Resultado["fluxo"] = pedacos.length
    ? {
        lentidao: filtro.lentidoes(),
        pedacos: pedacos.length,
        relogioMs: mediaEP99(pedacos.map((p) => p.relogioS * 1000)),
        cpuMs: mediaEP99(pedacos.map((p) => p.cpuS * 1000)),
        cpuPorSegundo: pedacos.reduce((a, p) => a + p.cpuS, 0) / (pedacos.length * PEDACO_S),
      }
    : undefined;
  return {
    id: filtro.id,
    rotulo: filtro.rotulo,
    versao: filtro.versao,
    quadroMs,
    correlacaoMs,
    lookaheadMs,
    conversoesMs,
    atrasoMs: quadroMs + correlacaoMs + lookaheadMs + conversoesMs,
    cpuPorSegundo: cpuS / audioS,
    falaBaixa,
    porQuadro,
    // Slice 4b reports per-frame loss averaged over phrases at each level.
    reprova: reprovaNaFalaBaixa(porQuadro.map((f) => f.mediaDb)),
    sobRuido,
    reprovaSobRuido: reprovaNaFalaBaixa(sobRuido.map((f) => f.mediaDb)),
    reducao,
    fluxo,
  };
}

/** Show one decimal place without displaying “-0.0”. */
const dB = (v: number): string => (Number.isFinite(v) ? (Math.abs(v) < 0.05 ? 0 : v).toFixed(1) : v > 0 ? "∞" : "−∞");
const NOME_DO_RUIDO: Record<TipoDeRuido, string> = { obra: "construction", musica: "music", conversa: "conversation" };

function argumento(nome: string): string | undefined {
  const i = process.argv.indexOf(`--${nome}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const python = process.env.BANCADA_REDUCAO_PYTHON;
  if (!python) throw new Error("BANCADA_REDUCAO_PYTHON is unset. See scripts/bancada-de-voz/README.md for setup.");
  const pedidos = (argumento("candidatos") ?? PADRAO.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
  for (const p of pedidos) if (!(CANDIDATOS as readonly string[]).includes(p)) throw new Error(`unknown candidate "${p}". Use ${CANDIDATOS.join(", ")}.`);
  const nFrases = Number(argumento("frases") ?? "12");
  if (!(nFrases >= 1)) throw new Error("--frases must be at least 1");

  const pasta = await pastaTemporaria();
  const inicio = new Date();
  process.stderr.write(`generating audio in ${pasta}\n`);
  const itens = await montarItens(nFrases, pasta);

  const resultados: Resultado[] = [];
  for (const filtro of [controle("nenhum"), controle("conversoes")]) resultados.push(await medir(filtro, itens));
  for (const id of pedidos) {
    process.stderr.write(`measuring ${id}\n`);
    const aberto = await abrirCandidato(id, python);
    if ("naoInstalou" in aberto) {
      resultados.push({ id, rotulo: id, versao: "—", naoInstalou: aberto.naoInstalou });
      continue;
    }
    try {
      resultados.push(await medir(aberto, itens));
    } finally {
      aberto.encerrar();
    }
  }
  await writeFile(join(pasta, "resultados.json"), JSON.stringify({ inicio: inicio.toISOString(), resultados }, null, 2));

  const snr = (tipo: TipoDeRuido, nivel: number): number => media(itens.flatMap((i) => i.misturas.filter((m) => m.tipo === tipo && m.snrDb === nivel).map((m) => m.snrMedidoDb)));
  const audioS = media(itens.map((i) => i.voz8k.length / TAXA_DA_PONTE));
  print(`## Noise reduction benchmark`);
  print();
  print(`Run started at ${inicio.toISOString()} on ${cpus().length} vCPU (${cpus()[0]?.model ?? "?"}), CPU only. ${itens.length} dataset utterances in the ${VOZ_PADRAO} Piper voice on a narrowband line (8 kHz). Average audio length ${audioS.toFixed(1)} s (${ANTES_S} s before speech and ${DEPOIS_S} s after).`);
  print();
  const instalados = resultados.filter((r) => !r.naoInstalou);
  for (const r of resultados) if (r.naoInstalou) print(`- **${r.rotulo} failed to load:** ${r.naoInstalou.replace(/\|/g, "/")}`);
  print();
  /**
   * Report the mean and worst loss. If a silent frame makes the mean infinite, include the count of
   * quiet frames that went silent.
   */
  const par = (v?: { mediaDb: number; piorDb: number; calados?: number; semCaladosDb?: number }): string => {
    if (!v) return "—";
    const base = `${dB(v.mediaDb)} / ${dB(v.piorDb)}`;
    if (!v.calados) return base;
    const resto = Number.isFinite(v.semCaladosDb) ? `; ${dB(v.semCaladosDb ?? Number.NaN)} for remaining frames` : "";
    return `${base} (${(v.calados * 100).toFixed(1)}% silent${resto})`;
  };
  const nivel = (picoDb: number): string => `${picoDb < 0 ? "−" : ""}${Math.abs(picoDb)} dB`;
  print(`### Quiet speech without noise, per frame (slice 4b) and whole utterance (slice 4)`);
  print();
  print(`Measure average loss in the weakest ${PARTE_MAIS_FRACA === 0.25 ? "quarter" : PARTE_MAIS_FRACA} of ${QUADRO_MS} ms speech frames within ${QUADRO_COM_FALA_DB} dB of the strongest clean frame. Each cell shows the mean and worst utterance in dB. A silent output frame counts as infinite loss. The cell then shows the share of weak frames that went silent and mean loss across the other frames, averaged per utterance. A candidate **fails** if mean loss exceeds ${LIMITE_PERDA_DB} dB at either level.`);
  print();
  print(`| Candidate | Version | Per frame −20 dB | Per frame −30 dB | Whole utterance −20 dB | Whole utterance −30 dB | Per-frame verdict |`);
  print(`|---|---|--:|--:|--:|--:|---|`);
  for (const r of instalados) {
    const q = (pico: number) => par(r.porQuadro?.find((x) => x.picoDb === pico));
    const f = (pico: number) => par(r.falaBaixa?.find((x) => x.picoDb === pico));
    print(`| ${r.rotulo} | ${r.versao} | ${q(-20)} | ${q(-30)} | ${f(-20)} | ${f(-30)} | ${r.reprova ? "**fails**" : "passes"} |`);
  }
  print();
  print(`### Quiet speech with noise, per frame (dB, mean / worst utterance)`);
  print();
  print(`Mix noise into the same frames at the requested ratio relative to quiet speech. Compare against clean speech using the delay measured without noise. Average two outputs, one with the noise and one with inverted noise, to isolate speech. With noise reduction off, loss is zero. Mean loss above ${LIMITE_PERDA_DB} dB appears in **bold**.`);
  for (const picoDb of PICOS_DA_FALA_BAIXA_DB) {
    print();
    print(`Quiet speech at ${nivel(picoDb)} relative to full scale`);
    print();
    const colunas = TIPOS_DE_RUIDO.flatMap((t) => NIVEIS_DB.map((n) => ({ t, n })));
    print(`| Candidate | ${colunas.map((c) => `${NOME_DO_RUIDO[c.t]} ${c.n} dB`).join(" | ")} |`);
    print(`|---|${colunas.map(() => "--:").join("|")}|`);
    for (const r of instalados) {
      const celulas = colunas.map((c) => {
        const v = r.sobRuido?.find((x) => x.picoDb === picoDb && x.tipo === c.t && x.snrDb === c.n);
        if (!v) return "—";
        const texto = par(v);
        return v.mediaDb > LIMITE_PERDA_DB || !Number.isFinite(v.mediaDb) ? `**${texto}**` : texto;
      });
      print(`| ${r.rotulo} | ${celulas.join(" | ")} |`);
    }
  }
  print();
  print(`With noise: ${instalados.map((r) => `${r.rotulo} ${r.reprovaSobRuido ? "**fails**" : "passes"}`).join("; ")}.`);
  print();
  print(`### Streaming CPU (${QUADRO_MS} ms chunks processed one at a time)`);
  print();
  print(`Time each chunk separately, including both sample rate conversions with the product's \`resample\` function and processing by the candidate, which retains state between chunks. The measure includes all audio in the run, with and without noise. CPU time includes every thread in the candidate process and the conversions in Node.`);
  print();
  print(`| Candidate | Chunks | Wall time per chunk, mean / p99 (ms) | CPU per chunk, mean / p99 (ms) | Single-core CPU per second of audio | Slow processing warnings (clips retried / clips failed) |`);
  print(`|---|--:|--:|--:|--:|--:|`);
  for (const r of instalados) {
    const f = r.fluxo;
    if (!f) {
      print(`| ${r.rotulo} | — | ${r.id === "nenhum" ? "no processing" : "streaming unavailable"} | — | — | — |`);
      continue;
    }
    print(`| ${r.rotulo} | ${f.pedacos} | ${f.relogioMs.media.toFixed(3)} / ${f.relogioMs.p99.toFixed(3)} | ${f.cpuMs.media.toFixed(3)} / ${f.cpuMs.p99.toFixed(3)} | ${(f.cpuPorSegundo * 100).toFixed(2)}% | ${f.lentidao.avisos} (${f.lentidao.refeitos}; ${f.lentidao.semPassar}) |`);
  }
  print();
  print(`### Latency (slice 4)`);
  print();
  print(`| Candidate | Total delay (ms) | frame + correlation + lookahead + conversions | Single-core CPU per second of audio across calls |`);
  print(`|---|--:|---|--:|`);
  for (const r of instalados) {
    const partes = [r.quadroMs, r.correlacaoMs, r.lookaheadMs, r.conversoesMs].map((v) => (v ?? 0).toFixed(1)).join(" + ");
    print(`| ${r.rotulo} | ${(r.atrasoMs ?? 0).toFixed(1)} | ${partes} | ${((r.cpuPorSegundo ?? 0) * 100).toFixed(2)}%${r.fluxo ? " (streaming)" : " (whole audio)"} |`);
  }
  print();
  print(`### Noise reduction (dB, mean across utterances in noise-only segments)`);
  print();
  const colunas = TIPOS_DE_RUIDO.flatMap((t) => NIVEIS_DB.map((n) => ({ t, n })));
  print(`| Candidate | ${colunas.map((c) => `${NOME_DO_RUIDO[c.t]} ${c.n} dB`).join(" | ")} |`);
  print(`|---|${colunas.map(() => "--:").join("|")}|`);
  print(`| *measured signal-to-noise ratio* | ${colunas.map((c) => `*${dB(snr(c.t, c.n))}*`).join(" | ")} |`);
  for (const r of instalados) {
    print(`| ${r.rotulo} | ${colunas.map((c) => dB(r.reducao?.find((x) => x.tipo === c.t && x.snrDb === c.n)?.reducaoDb ?? Number.NaN)).join(" | ")} |`);
  }
  print();
  print(`### Licenses and sources`);
  print();
  print(`| Candidate | License | Source | Checked on |`);
  print(`|---|---|---|---|`);
  for (const id of pedidos) {
    const f = FONTES[id];
    if (f) print(`| ${id} | ${f.licenca} | ${f.fonte} | ${f.conferidoEm} |`);
  }
  print();
  print(`Raw results: ${join(pasta, "resultados.json")} (outside the repository).`);
}

main().catch((erro: unknown) => {
  process.stderr.write(`${erro instanceof Error ? erro.message : String(erro)}\n`);
  process.exitCode = 1;
});
