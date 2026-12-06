import { describe, expect, it } from "vitest";
import { Orcamento } from "./orcamento";
import { PEDACO_MS, bytesPorPedaco, enviarEmTempoReal, type Relogio } from "./tempo-real";

/** The stub clock advances immediately in `esperarAte` and logs each wait. */
function relogioFalso(inicio = 1000): Relogio & { esperas: number[] } {
  let agora = inicio;
  const esperas: number[] = [];
  return {
    esperas,
    agora: () => agora,
    esperarAte: async (instante) => {
      esperas.push(instante);
      agora = Math.max(agora, instante);
    },
  };
}

describe("enviarEmTempoReal", () => {
  it("sends 20 ms chunks only after their time has elapsed without accumulating delay", async () => {
    const relogio = relogioFalso();
    const enviados: { tamanho: number; em: number }[] = [];
    // 1 s of 8 kHz audio contains 50 chunks of 320 bytes.
    const pcm = Buffer.alloc(8000 * 2);
    const { inicioMs, fimMs, pedacos, bytes, atrasoMaxMs } = await enviarEmTempoReal(pcm, 8000, (p) => enviados.push({ tamanho: p.length, em: relogio.agora() }), relogio);

    expect(pedacos).toBe(50);
    expect(enviados.every((e) => e.tamanho === 320)).toBe(true);
    expect(enviados.map((e) => e.em - inicioMs)).toEqual(Array.from({ length: 50 }, (_, i) => (i + 1) * PEDACO_MS));
    expect(fimMs - inicioMs).toBe(1000);
    expect(bytes).toBe(16000);
    expect(atrasoMaxMs).toBe(0);
  });

  it("reports worst chunk delay against schedule when delivery falls off pace", async () => {
    let agora = 0;
    const relogio: Relogio = {
      agora: () => agora,
      // Simulate a 12 s stall before the third chunk. Later chunks are late until delivery catches
      // up.
      esperarAte: async (instante) => {
        agora = Math.max(agora, instante === 60 ? 12060 : instante);
      },
    };
    const { inicioMs, fimMs, bytes, atrasoMaxMs } = await enviarEmTempoReal(Buffer.alloc(320 * 5), 8000, () => {}, relogio);
    expect(atrasoMaxMs).toBe(12000);
    expect(bytes).toBe(1600);
    expect(fimMs - inicioMs - 100).toBe(11960);
  });

  it("does not send a whole file or emit chunks before their schedule", async () => {
    const relogio = relogioFalso(0);
    const momentos: number[] = [];
    await enviarEmTempoReal(Buffer.alloc(16000 * 2 * 0.1), 16000, () => momentos.push(relogio.agora()), relogio);
    // 100 ms at 16 kHz gives 5 chunks of 640 bytes, due at 20, 40, 60, 80, and 100 ms.
    expect(bytesPorPedaco(16000)).toBe(640);
    expect(momentos).toEqual([20, 40, 60, 80, 100]);
    expect(relogio.esperas).toEqual([20, 40, 60, 80, 100]);
  });

  it("uses absolute deadlines so a delayed chunk does not delay later chunks", async () => {
    let agora = 0;
    const relogio: Relogio = {
      agora: () => agora,
      // The first send runs 15 ms late on a busy host. Subsequent chunks stay on schedule.
      esperarAte: async (instante) => {
        agora = Math.max(agora, instante === 20 ? 35 : instante);
      },
    };
    const momentos: number[] = [];
    await enviarEmTempoReal(Buffer.alloc(320 * 3), 8000, () => momentos.push(agora), relogio);
    expect(momentos).toEqual([35, 40, 60]);
  });

  it("sends the final partial chunk at its actual size", async () => {
    const tamanhos: number[] = [];
    await enviarEmTempoReal(Buffer.alloc(320 + 100), 8000, (p) => tamanhos.push(p.length), relogioFalso());
    expect(tamanhos).toEqual([320, 100]);
  });

  it("stops when requested", async () => {
    let enviados = 0;
    await enviarEmTempoReal(Buffer.alloc(320 * 10), 8000, () => enviados++, relogioFalso(), () => enviados >= 3);
    expect(enviados).toBe(3);
  });
});

describe("Orcamento", () => {
  it("stops before exceeding the cap", () => {
    const orcamento = new Orcamento(0.05);
    expect(orcamento.cabe(0.03)).toBe(true);
    orcamento.somar(0.03);
    expect(orcamento.cabe(0.02)).toBe(true);
    expect(orcamento.cabe(0.021)).toBe(false);
    expect(new Orcamento(0).cabe(0.0001)).toBe(false);
    expect(new Orcamento(0).cabe(0)).toBe(true);
  });

  it("reports per-service spend and the combined total", () => {
    const orcamento = new Orcamento(1);
    orcamento.somar(0.01, "deepgram");
    orcamento.somar(0.002, "jev");
    orcamento.somar(0.03, "deepgram");
    orcamento.somar(0.005);
    expect(orcamento.porServico()).toEqual([
      ["deepgram", expect.closeTo(0.04, 12)],
      ["jev", 0.002],
    ]);
    expect(orcamento.gasto).toBeCloseTo(0.047, 12);
  });
});
