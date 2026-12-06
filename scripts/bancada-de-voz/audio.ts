/**
 * Benchmark audio helpers for WAV files, speech boundaries, RMS, and noise mixing. Use
 * little-endian mono PCM16 in a `Buffer`, as in the rest of Arcanex Voice.
 */

/** Read a mono PCM16 WAV file and return its samples and sample rate. */
export function lerWav(arquivo: Buffer): { pcm16: Buffer; taxaHz: number } {
  if (arquivo.toString("ascii", 0, 4) !== "RIFF" || arquivo.toString("ascii", 8, 12) !== "WAVE") throw new Error("input is not a WAV file");
  let taxaHz = 0;
  let offset = 12;
  while (offset + 8 <= arquivo.length) {
    const id = arquivo.toString("ascii", offset, offset + 4);
    const tamanho = arquivo.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      const formato = arquivo.readUInt16LE(offset + 8);
      const canais = arquivo.readUInt16LE(offset + 10);
      const bits = arquivo.readUInt16LE(offset + 22);
      if (formato !== 1 || canais !== 1 || bits !== 16) throw new Error(`WAV input must be mono PCM16 (received format ${formato}, ${canais} channels, ${bits} bits)`);
      taxaHz = arquivo.readUInt32LE(offset + 12);
    }
    if (id === "data") return { pcm16: Buffer.from(arquivo.subarray(offset + 8, Math.min(arquivo.length, offset + 8 + tamanho))), taxaHz };
    offset += 8 + tamanho + (tamanho % 2);
  }
  throw new Error("WAV input is missing a data chunk");
}

export function amostras(pcm16: Buffer): Float64Array {
  const out = new Float64Array(pcm16.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = pcm16.readInt16LE(i * 2);
  return out;
}

export function paraPcm16(valores: ArrayLike<number>): Buffer {
  const out = Buffer.alloc(valores.length * 2);
  for (let i = 0; i < valores.length; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(valores[i] ?? 0))), i * 2);
  return out;
}

export function rms(valores: ArrayLike<number>, inicio = 0, fim = valores.length): number {
  let soma = 0;
  for (let i = inicio; i < fim; i++) soma += (valores[i] ?? 0) ** 2;
  return fim > inicio ? Math.sqrt(soma / (fim - inicio)) : 0;
}

/**
 * Find speech boundaries in samples. Use the first and last 10 ms frames whose RMS is within 40 dB
 * of the peak. Apply this to clean synthetic speech before adding noise.
 */
export function regiaoDaFala(valores: ArrayLike<number>, taxaHz: number): { inicio: number; fim: number } {
  const quadro = Math.round(taxaHz / 100);
  let pico = 0;
  for (let i = 0; i < valores.length; i++) pico = Math.max(pico, Math.abs(valores[i] ?? 0));
  const limiar = pico * 10 ** (-40 / 20);
  let inicio = -1;
  let fim = -1;
  for (let q = 0; q * quadro < valores.length; q++) {
    const a = q * quadro;
    const b = Math.min(valores.length, a + quadro);
    if (rms(valores, a, b) > limiar) {
      if (inicio < 0) inicio = a;
      fim = b;
    }
  }
  return inicio < 0 ? { inicio: 0, fim: 0 } : { inicio, fim };
}

/**
 * Mix voice and noise at the requested ratio in dB, measured from each signal’s RMS during the
 * speech interval. If the mix clips, scale both signals down to preserve the ratio. Report the
 * measured ratio after rounding with the result.
 */
export function misturar(
  voz: Float64Array,
  ruido: Float64Array,
  snrDb: number,
  fala: { inicio: number; fim: number },
): { mistura: Float64Array; snrMedidoDb: number; ruidoNoNivel: Float64Array; escala: number } {
  if (ruido.length < voz.length) throw new Error("noise audio must cover the full speech segment");
  const rmsVoz = rms(voz, fala.inicio, fala.fim);
  const rmsRuido = rms(ruido, fala.inicio, fala.fim);
  if (rmsVoz === 0 || rmsRuido === 0) throw new Error("speech or noise audio has no energy in the speech segment");
  const ganho = rmsVoz / (rmsRuido * 10 ** (snrDb / 20));
  const mistura = new Float64Array(voz.length);
  let pico = 0;
  for (let i = 0; i < voz.length; i++) {
    mistura[i] = (voz[i] ?? 0) + ganho * (ruido[i] ?? 0);
    pico = Math.max(pico, Math.abs(mistura[i] ?? 0));
  }
  const escala = pico > 30000 ? 30000 / pico : 1;
  const vozFinal = new Float64Array(voz.length);
  const ruidoFinal = new Float64Array(voz.length);
  for (let i = 0; i < voz.length; i++) {
    mistura[i] = (mistura[i] ?? 0) * escala;
    vozFinal[i] = (voz[i] ?? 0) * escala;
    ruidoFinal[i] = ganho * (ruido[i] ?? 0) * escala;
  }
  const snrMedidoDb = 20 * Math.log10(rms(vozFinal, fala.inicio, fala.fim) / rms(ruidoFinal, fala.inicio, fala.fim));
  return { mistura, snrMedidoDb, ruidoNoNivel: ruidoFinal, escala };
}
