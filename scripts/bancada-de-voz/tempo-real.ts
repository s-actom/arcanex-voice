/**
 * Send each 20 ms audio chunk on the clock, as in a real call. Sending a whole file measures
 * provider throughput. Send chunk `i` at `inicio + (i + 1) · 20 ms`, when its audio would have
 * finished playing. Schedule against absolute times so delays between chunks do not accumulate.
 */

export const PEDACO_MS = 20;

/**
 * If sending or the subsequent wait runs this far behind schedule, mark the item as off pace and
 * exclude it from latency calculations. The 100 ms limit is five chunks, well above `setTimeout`
 * jitter and well below the latencies measured here.
 */
export const LIMITE_FORA_DO_RITMO_MS = 100;

/** The benchmark clock reads `performance.now()`. Tests use a stub. */
export interface Relogio {
  /** Milliseconds from a monotonic clock. */
  agora(): number;
  /** Resolve when `agora()` reaches or has already passed `instanteMs`. */
  esperarAte(instanteMs: number): Promise<void>;
}

export const relogioDoSistema: Relogio = {
  agora: () => performance.now(),
  esperarAte: (instanteMs) =>
    new Promise((resolve) => {
      const falta = instanteMs - performance.now();
      if (falta <= 0) resolve();
      else setTimeout(resolve, falta);
    }),
};

/** Bytes per 20 ms chunk of mono PCM16: 320 at 8 kHz or 640 at 16 kHz. */
export function bytesPorPedaco(taxaHz: number): number {
  return ((taxaHz * PEDACO_MS) / 1000) * 2;
}

/**
 * Send mono `pcm16` at `taxaHz` in 20 ms chunks, each at its scheduled time. Send the final partial
 * chunk at its actual size. Return the start time (audio zero), last send time, bytes sent, and
 * maximum lateness so the caller can detect timing drift.
 */
export async function enviarEmTempoReal(
  pcm16: Buffer,
  taxaHz: number,
  enviar: (pedaco: Buffer) => void,
  relogio: Relogio,
  parar: () => boolean = () => false,
): Promise<{ inicioMs: number; fimMs: number; pedacos: number; bytes: number; atrasoMaxMs: number }> {
  const tamanho = bytesPorPedaco(taxaHz);
  const inicioMs = relogio.agora();
  let pedacos = 0;
  let fimMs = inicioMs;
  let bytes = 0;
  let atrasoMaxMs = 0;
  for (let offset = 0; offset < pcm16.length; offset += tamanho) {
    if (parar()) break;
    const horario = inicioMs + (pedacos + 1) * PEDACO_MS;
    await relogio.esperarAte(horario);
    const pedaco = pcm16.subarray(offset, Math.min(offset + tamanho, pcm16.length));
    enviar(pedaco);
    pedacos++;
    bytes += pedaco.length;
    fimMs = relogio.agora();
    atrasoMaxMs = Math.max(atrasoMaxMs, fimMs - horario);
  }
  return { inicioMs, fimMs, pedacos, bytes, atrasoMaxMs };
}
