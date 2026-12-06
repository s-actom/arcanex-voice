/**
 * Noise-reduction benchmark metrics (DESA-24 design slice 4, section 5 of
 * `docs/specs/2026-11-14-ambiente-barulhento.md`). These calculations need no model or subprocess.
 * `regua-da-reducao.test.ts` covers them in `pnpm verify`.
 *
 * - Quiet-speech loss: process clean synthetic speech at peak levels of −20 dB and −30 dB relative
 *   to full scale. Measure the input-to-output energy ratio over the speech interval after aligning
 *   the output by measured delay. Fail above 1 dB.
 * - Noise reduction: measure the same energy ratio during noise-only intervals before and after
 *   speech, with the noise scaled to the requested speech-to-noise ratio.
 * - Delay: use the offset that maximizes input-output correlation.
 *
 * Slice 4b adds these measurements because whole-phrase energy can hide a clipped weak syllable:
 * - Per-frame loss: split audio into 20 ms frames. Keep frames within `QUADRO_COM_FALA_DB` of the
 *   strongest clean frame. For the quietest quarter, measure input-to-output energy ratio in dB and
 *   average the frame losses. A fully silenced frame has infinite loss. Fail when the mean exceeds
 *   1 dB.
 * - Quiet speech under noise: apply the same metric in noise, comparing the same frames to clean
 *   speech using the delay measured without noise. Filter speech mixed with normal noise and a
 *   separate copy with inverted noise. Average the two outputs to isolate speech and cancel noise.
 *   This phase inversion approach (Hagerman and Olofsson, 2004) depends on the filter treating both
 *   mixes similarly. Their equal speech-to-noise ratios and spectra usually satisfy that condition.
 */

/** Fail candidates whose quiet-speech loss exceeds this limit in dB. */
export const LIMITE_PERDA_DB = 1;
/** Quiet-speech levels measured as peak dB below full scale. */
export const PICOS_DA_FALA_BAIXA_DB = [-20, -30] as const;

/** Frame length in milliseconds for the per-frame metric. */
export const QUADRO_MS = 20;
/** A frame has speech when its energy is within this many dB of the strongest clean frame. */
export const QUADRO_COM_FALA_DB = 30;
/** The quietest speech-frame fraction included in the per-frame metric. */
export const PARTE_MAIS_FRACA = 0.25;

export interface Trecho {
  inicio: number;
  fim: number;
}

function energia(valores: ArrayLike<number>, inicio: number, fim: number): number {
  let soma = 0;
  for (let i = Math.max(0, inicio); i < Math.min(valores.length, fim); i++) soma += (valores[i] ?? 0) ** 2;
  return soma;
}

/** A voz com o pico em `picoDb` abaixo do fundo de escala do PCM16. */
export function escalarAoPico(voz: ArrayLike<number>, picoDb: number): Float64Array {
  let pico = 0;
  for (let i = 0; i < voz.length; i++) pico = Math.max(pico, Math.abs(voz[i] ?? 0));
  if (pico === 0) throw new Error("speech audio has no energy");
  const ganho = (32767 * 10 ** (picoDb / 20)) / pico;
  return Float64Array.from({ length: voz.length }, (_, i) => (voz[i] ?? 0) * ganho);
}

/**
 * Use normalized correlation over the given interval to find the best alignment from 0 to `maximo`
 * samples. Return 0 when there is no positive correlation, as with silent output.
 */
export function atrasoPorCorrelacao(entrada: ArrayLike<number>, saida: ArrayLike<number>, trecho: Trecho, maximo: number): number {
  let melhor = 0;
  let melhorValor = 0;
  const eEntrada = energia(entrada, trecho.inicio, trecho.fim);
  for (let d = 0; d <= maximo; d++) {
    let soma = 0;
    for (let i = trecho.inicio; i < trecho.fim && i + d < saida.length; i++) soma += (entrada[i] ?? 0) * (saida[i + d] ?? 0);
    const eSaida = energia(saida, trecho.inicio + d, trecho.fim + d);
    const valor = eEntrada > 0 && eSaida > 0 ? soma / Math.sqrt(eEntrada * eSaida) : 0;
    if (valor > melhorValor) {
      melhorValor = valor;
      melhor = d;
    }
  }
  return melhor;
}

/**
 * Energy ratio in dB between input intervals and matching output intervals shifted by the delay.
 */
export function razaoDeEnergiaDb(entrada: ArrayLike<number>, saida: ArrayLike<number>, trechos: readonly Trecho[], atraso: number): number {
  let eEntrada = 0;
  let eSaida = 0;
  for (const t of trechos) {
    eEntrada += energia(entrada, t.inicio, t.fim);
    eSaida += energia(saida, t.inicio + atraso, t.fim + atraso);
  }
  if (eEntrada === 0) throw new Error("input segment has no audio energy");
  return eSaida === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10(eEntrada / eSaida);
}

/** Speech loss in dB. A negative value means the output is louder than the input. */
export function perdaNaFalaDb(entrada: ArrayLike<number>, saida: ArrayLike<number>, fala: Trecho, atraso: number): number {
  return razaoDeEnergiaDb(entrada, saida, [fala], atraso);
}

/** Fail if speech loss exceeds the limit at any quiet-speech level. */
export function reprovaNaFalaBaixa(perdasDb: readonly number[]): boolean {
  return perdasDb.some((p) => !(p <= LIMITE_PERDA_DB));
}

/**
 * Filter quiet speech and return the loss and verdict at each measured level. The benchmark
 * supplies the candidate process as the filter. Tests use a function.
 */
export async function medirFalaBaixa(
  voz: ArrayLike<number>,
  fala: Trecho,
  filtro: (entrada: Float64Array) => ArrayLike<number> | Promise<ArrayLike<number>>,
  atrasoMaximo: number,
): Promise<{ perdasDb: number[]; atrasos: number[]; reprova: boolean }> {
  const perdasDb: number[] = [];
  const atrasos: number[] = [];
  for (const picoDb of PICOS_DA_FALA_BAIXA_DB) {
    const entrada = escalarAoPico(voz, picoDb);
    const saida = await filtro(entrada);
    const atraso = atrasoPorCorrelacao(entrada, saida, fala, atrasoMaximo);
    atrasos.push(atraso);
    perdasDb.push(perdaNaFalaDb(entrada, saida, fala, atraso));
  }
  return { perdasDb, atrasos, reprova: reprovaNaFalaBaixa(perdasDb) };
}

/** The full `QUADRO_MS` frames inside the speech interval. Discard a partial last frame. */
function quadrosDoTrecho(fala: Trecho, taxaHz: number): Trecho[] {
  const n = Math.round((taxaHz * QUADRO_MS) / 1000);
  const quadros: Trecho[] = [];
  for (let a = fala.inicio; a + n <= fala.fim; a += n) quadros.push({ inicio: a, fim: a + n });
  return quadros;
}

/**
 * Select the quietest quarter of clean speech frames, from weakest to strongest. A speech frame is
 * within `QUADRO_COM_FALA_DB` of the strongest frame. Selection depends only on the waveform, so
 * use the same frames at −20 and −30 dB peak, with or without noise.
 */
export function quadrosMaisFracos(voz: ArrayLike<number>, fala: Trecho, taxaHz: number): Trecho[] {
  const comEnergia = quadrosDoTrecho(fala, taxaHz).map((q) => ({ q, e: energia(voz, q.inicio, q.fim) }));
  const maisForte = Math.max(0, ...comEnergia.map((x) => x.e));
  if (maisForte === 0) throw new Error("speech frames contain no audio energy");
  const piso = maisForte * 10 ** (-QUADRO_COM_FALA_DB / 10);
  const comFala = comEnergia.filter((x) => x.e > 0 && x.e >= piso).sort((a, b) => a.e - b.e);
  return comFala.slice(0, Math.max(1, Math.ceil(comFala.length * PARTE_MAIS_FRACA))).map((x) => x.q);
}

/**
 * Compute loss in dB per frame and average it, comparing the reference with the delayed output.
 * Zero output in any frame makes both its loss and the overall mean infinite. `calados` reports the
 * silent frame share and `semCaladosDb` averages the rest to quantify remaining loss. Only the full
 * mean determines pass or fail.
 */
export function perdaPorQuadroDb(
  referencia: ArrayLike<number>,
  saida: ArrayLike<number>,
  quadros: readonly Trecho[],
  atraso: number,
): { mediaDb: number; porQuadroDb: number[]; calados: number; semCaladosDb: number } {
  if (quadros.length === 0) throw new Error("no frames to measure");
  const porQuadroDb = quadros.map((q) => razaoDeEnergiaDb(referencia, saida, [q], atraso));
  const falam = porQuadroDb.filter((p) => p !== Number.POSITIVE_INFINITY);
  return {
    mediaDb: porQuadroDb.reduce((a, b) => a + b, 0) / porQuadroDb.length,
    porQuadroDb,
    calados: 1 - falam.length / porQuadroDb.length,
    // Average only frames that were not fully silenced. If all went silent, the result is NaN.
    semCaladosDb: falam.length ? falam.reduce((a, b) => a + b, 0) / falam.length : Number.NaN,
  };
}

/**
 * For the clean per-frame metric, filter speech with peaks at −20 and −30 dB and average loss
 * across the quietest quarter of speech frames. Fail if either level exceeds 1 dB. Report
 * whole-phrase loss (slice 4) for the same output alongside the per-frame result.
 */
export async function medirPorQuadro(
  voz: ArrayLike<number>,
  fala: Trecho,
  taxaHz: number,
  filtro: (entrada: Float64Array) => ArrayLike<number> | Promise<ArrayLike<number>>,
  atrasoMaximo: number,
): Promise<{ perdasDb: number[]; calados: number[]; semCaladosDb: number[]; perdasFraseDb: number[]; atrasos: number[]; reprova: boolean }> {
  const quadros = quadrosMaisFracos(voz, fala, taxaHz);
  const perdasDb: number[] = [];
  const calados: number[] = [];
  const semCaladosDb: number[] = [];
  const perdasFraseDb: number[] = [];
  const atrasos: number[] = [];
  for (const picoDb of PICOS_DA_FALA_BAIXA_DB) {
    const entrada = escalarAoPico(voz, picoDb);
    const saida = await filtro(entrada);
    const atraso = atrasoPorCorrelacao(entrada, saida, fala, atrasoMaximo);
    atrasos.push(atraso);
    const porQuadro = perdaPorQuadroDb(entrada, saida, quadros, atraso);
    perdasDb.push(porQuadro.mediaDb);
    calados.push(porQuadro.calados);
    semCaladosDb.push(porQuadro.semCaladosDb);
    perdasFraseDb.push(perdaNaFalaDb(entrada, saida, fala, atraso));
  }
  return { perdasDb, calados, semCaladosDb, perdasFraseDb, atrasos, reprova: reprovaNaFalaBaixa(perdasDb) };
}

/**
 * Per-frame metric under noise. `vozNoNivel` holds scaled quiet speech, and `ruidoNoNivel` holds
 * noise scaled for the requested ratio. Start separate filter runs for `voz + ruído` and
 * `voz − ruído`, then average the outputs to isolate the speech. Compare against clean speech in
 * the weakest frames only, using `atraso` measured without noise because noise distorts
 * correlation. This prevents residual noise from hiding a lost weak syllable.
 */
export async function medirSobRuido(
  vozNoNivel: ArrayLike<number>,
  ruidoNoNivel: ArrayLike<number>,
  quadros: readonly Trecho[],
  atraso: number,
  filtro: (entrada: Float64Array) => ArrayLike<number> | Promise<ArrayLike<number>>,
): Promise<{ mediaDb: number; calados: number; semCaladosDb: number }> {
  if (ruidoNoNivel.length < vozNoNivel.length) throw new Error("noise audio must cover the full speech segment");
  const comRuido = Float64Array.from({ length: vozNoNivel.length }, (_, i) => (vozNoNivel[i] ?? 0) + (ruidoNoNivel[i] ?? 0));
  const comRuidoInvertido = Float64Array.from({ length: vozNoNivel.length }, (_, i) => (vozNoNivel[i] ?? 0) - (ruidoNoNivel[i] ?? 0));
  const saida = await filtro(comRuido);
  const saidaInvertida = await filtro(comRuidoInvertido);
  const vozNaSaida = Float64Array.from({ length: Math.min(saida.length, saidaInvertida.length) }, (_, i) => ((saida[i] ?? 0) + (saidaInvertida[i] ?? 0)) / 2);
  const { mediaDb, calados, semCaladosDb } = perdaPorQuadroDb(vozNoNivel, vozNaSaida, quadros, atraso);
  return { mediaDb, calados, semCaladosDb };
}

/** Mean and nearest-rank p99 of a list of timings. */
export function mediaEP99(valores: readonly number[]): { media: number; p99: number } {
  if (valores.length === 0) throw new Error("no values to measure");
  const ordenados = [...valores].sort((a, b) => a - b);
  const p99 = ordenados[Math.min(ordenados.length - 1, Math.ceil(0.99 * ordenados.length) - 1)] ?? 0;
  return { media: valores.reduce((a, b) => a + b, 0) / valores.length, p99 };
}
