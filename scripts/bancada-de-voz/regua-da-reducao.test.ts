import { describe, expect, it } from "vitest";
import { misturar } from "./audio";
import {
  LIMITE_PERDA_DB,
  PARTE_MAIS_FRACA,
  QUADRO_COM_FALA_DB,
  QUADRO_MS,
  atrasoPorCorrelacao,
  escalarAoPico,
  mediaEP99,
  medirFalaBaixa,
  medirPorQuadro,
  medirSobRuido,
  perdaPorQuadroDb,
  quadrosMaisFracos,
  razaoDeEnergiaDb,
  reprovaNaFalaBaixa,
} from "./regua-da-reducao";
import { sorteio } from "./ruido";

const TAXA = 8000;

/**
 * Generate speech-like tones with syllable envelopes and 0.5 s of silence on each side, without
 * TTS.
 */
function falaDeTeste(): { voz: Float64Array; fala: { inicio: number; fim: number } } {
  const rand = sorteio(7);
  const antes = TAXA / 2;
  const duracao = TAXA * 2;
  const voz = new Float64Array(antes + duracao + TAXA / 2);
  for (let i = 0; i < duracao; i++) {
    const s = i / TAXA;
    const silaba = Math.max(0, Math.sin(Math.PI * 4 * s));
    const f0 = 120 + 30 * Math.sin(2 * Math.PI * 0.7 * s);
    voz[antes + i] = silaba * (Math.sin(2 * Math.PI * f0 * s) + 0.5 * Math.sin(2 * Math.PI * 3 * f0 * s) + 0.1 * (rand() * 2 - 1));
  }
  return { voz, fala: { inicio: antes, fim: antes + duracao } };
}

const atenuar = (db: number) => (x: Float64Array) => x.map((v) => v * 10 ** (-db / 20));
const atrasar = (n: number) => (x: Float64Array) => Float64Array.from({ length: x.length }, (_, i) => (i >= n ? (x[i - n] ?? 0) : 0));

describe("quiet-speech loss metric", () => {
  const { voz, fala } = falaDeTeste();

  it("passes an unchanged signal with zero loss at both levels", async () => {
    const r = await medirFalaBaixa(voz, fala, (x) => x, 400);
    expect(r.perdasDb).toHaveLength(2);
    for (const p of r.perdasDb) expect(p).toBeCloseTo(0, 6);
    expect(r.reprova).toBe(false);
  });

  it("um filtro que atenua 2 dB reprova", async () => {
    const r = await medirFalaBaixa(voz, fala, atenuar(2), 400);
    for (const p of r.perdasDb) expect(p).toBeCloseTo(2, 6);
    expect(r.reprova).toBe(true);
  });

  it("applies the 1 dB limit: 0.9 passes and 1.1 fails", async () => {
    expect(LIMITE_PERDA_DB).toBe(1);
    expect((await medirFalaBaixa(voz, fala, atenuar(0.9), 400)).reprova).toBe(false);
    expect((await medirFalaBaixa(voz, fala, atenuar(1.1), 400)).reprova).toBe(true);
  });

  it("fails a quiet-speech filter that cuts only below −25 dB peak at the −30 dB level", async () => {
    const portaDeRuido = (x: Float64Array) => {
      let pico = 0;
      for (const v of x) pico = Math.max(pico, Math.abs(v));
      return pico < 32767 * 10 ** (-25 / 20) ? x.map(() => 0) : x;
    };
    const r = await medirFalaBaixa(voz, fala, portaDeRuido, 400);
    expect(r.perdasDb[0]).toBeCloseTo(0, 6);
    expect(r.perdasDb[1]).toBe(Number.POSITIVE_INFINITY);
    expect(r.reprova).toBe(true);
  });

  it("measures output delay without counting it as loss", async () => {
    const r = await medirFalaBaixa(voz, fala, atrasar(160), 400);
    expect(r.atrasos).toEqual([160, 160]);
    for (const p of r.perdasDb) expect(p).toBeCloseTo(0, 6);
    expect(r.reprova).toBe(false);
  });

  it("fails a nonnumeric loss", () => {
    expect(reprovaNaFalaBaixa([0.2, Number.NaN])).toBe(true);
  });
});

describe("metric calculations", () => {
  it("escala ao pico pedido", () => {
    const x = escalarAoPico([0, 1000, -4000, 2000], -20);
    expect(Math.max(...x.map(Math.abs))).toBeCloseTo(32767 / 10, 6);
  });

  it("measures noise reduction as an energy ratio in dB over the given intervals", () => {
    const ruido = Float64Array.from({ length: 1000 }, (_, i) => Math.sin(i));
    const saida = ruido.map((v) => v / 10);
    expect(razaoDeEnergiaDb(ruido, saida, [{ inicio: 0, fim: 500 }, { inicio: 600, fim: 1000 }], 0)).toBeCloseTo(20, 6);
  });

  it("does not invent delay from silent output", () => {
    expect(atrasoPorCorrelacao([1, 2, 3, 4], [0, 0, 0, 0], { inicio: 0, fim: 4 }, 2)).toBe(0);
  });
});

/**
 * Zero each 20 ms frame starting at sample 0 if its energy is more than `db` below the strongest
 * frame.
 */
const zerarQuadrosFracos = (db: number) => (x: Float64Array) => {
  const n = (TAXA * QUADRO_MS) / 1000;
  const energias: number[] = [];
  for (let a = 0; a < x.length; a += n) energias.push(x.subarray(a, a + n).reduce((s, v) => s + v * v, 0));
  const piso = Math.max(...energias) * 10 ** (-db / 10);
  return x.map((v, i) => ((energias[Math.floor(i / n)] ?? 0) < piso ? 0 : v));
};
/**
 * Attenuate only frames more than 12 dB below peak by `db`, simulating partial loss of a weak
 * syllable.
 */
const atenuarQuadrosFracos = (db: number) => (x: Float64Array) => {
  const zerado = zerarQuadrosFracos(12)(x);
  return x.map((v, i) => (zerado[i] === 0 ? v * 10 ** (-db / 20) : v));
};

describe("per-frame metric (slice 4b)", () => {
  const { voz, fala } = falaDeTeste();

  it("uses 20 ms frames and selects the quietest quarter with speech", () => {
    expect(QUADRO_MS).toBe(20);
    expect(PARTE_MAIS_FRACA).toBe(0.25);
    const quadros = quadrosMaisFracos(voz, fala, TAXA);
    for (const q of quadros) expect(q.fim - q.inicio).toBe(160);
    const total = Math.floor((fala.fim - fala.inicio) / 160);
    expect(quadros.length).toBeGreaterThan(0);
    expect(quadros.length).toBeLessThanOrEqual(Math.ceil(total / 4));
  });

  it("considers every 20 ms speech frame and matches the independent calculation", () => {
    const energias: { inicio: number; e: number }[] = [];
    for (let a = fala.inicio; a + 160 <= fala.fim; a += 160) energias.push({ inicio: a, e: voz.subarray(a, a + 160).reduce((s, v) => s + v * v, 0) });
    const forte = Math.max(...energias.map((x) => x.e));
    const comFala = energias.filter((x) => x.e > 0 && x.e >= forte / 1000).sort((a, b) => a.e - b.e);
    const esperados = comFala.slice(0, Math.ceil(comFala.length / 4)).map((x) => x.inicio);
    expect(quadrosMaisFracos(voz, fala, TAXA).map((q) => q.inicio)).toEqual(esperados);
  });

  it("selects the same frames at −20 and −30 dB", () => {
    expect(quadrosMaisFracos(escalarAoPico(voz, -30), fala, TAXA)).toEqual(quadrosMaisFracos(escalarAoPico(voz, -20), fala, TAXA));
  });

  it("a filter silencing frames more than 12 dB below peak passes whole-phrase and fails per-frame evaluation", async () => {
    const filtro = zerarQuadrosFracos(12);
    const fraseInteira = await medirFalaBaixa(voz, fala, filtro, 400);
    expect(fraseInteira.reprova).toBe(false);
    const porQuadro = await medirPorQuadro(voz, fala, TAXA, filtro, 400);
    expect(porQuadro.reprova).toBe(true);
    for (const p of porQuadro.perdasDb) expect(p).toBeGreaterThan(LIMITE_PERDA_DB);
  });

  it("attenuating only a weak syllable by 3 dB passes whole-phrase and fails per-frame evaluation", async () => {
    const filtro = atenuarQuadrosFracos(3);
    expect((await medirFalaBaixa(voz, fala, filtro, 400)).reprova).toBe(false);
    const r = await medirPorQuadro(voz, fala, TAXA, filtro, 400);
    expect(r.reprova).toBe(true);
  });

  it("frames more than 30 dB below the strongest are not speech, so silencing only those passes", async () => {
    expect(QUADRO_COM_FALA_DB).toBe(30);
    const r = await medirPorQuadro(voz, fala, TAXA, zerarQuadrosFracos(40), 400);
    expect(r.reprova).toBe(false);
    for (const p of r.perdasDb) expect(p).toBeCloseTo(0, 6);
  });

  it("unchanged, delayed, and 0.5 dB attenuated signals pass, while 1.5 dB fails", async () => {
    for (const filtro of [(x: Float64Array) => x, atrasar(160), atenuar(0.5)]) {
      const r = await medirPorQuadro(voz, fala, TAXA, filtro, 400);
      expect(r.reprova).toBe(false);
    }
    const r = await medirPorQuadro(voz, fala, TAXA, atenuar(1.5), 400);
    for (const p of r.perdasDb) expect(p).toBeCloseTo(1.5, 6);
    expect(r.reprova).toBe(true);
  });

  it("averages loss per frame and reports infinite loss for a silenced frame", () => {
    const q = [{ inicio: 0, fim: 4 }, { inicio: 4, fim: 8 }];
    const ref = [1, 1, 1, 1, 1, 1, 1, 1];
    expect(perdaPorQuadroDb(ref, ref.map((v, i) => (i < 4 ? v / 10 : v)), q, 0).mediaDb).toBeCloseTo(10, 6);
    const calado = perdaPorQuadroDb(ref, ref.map((v, i) => (i < 4 ? 0 : v)), q, 0);
    expect(calado.mediaDb).toBe(Number.POSITIVE_INFINITY);
    expect(calado.calados).toBe(0.5);
    expect(calado.semCaladosDb).toBeCloseTo(0, 6);
    expect(perdaPorQuadroDb(ref, ref.map(() => 0), q, 0).semCaladosDb).toBeNaN();
  });
});

describe("quiet speech under noise (slice 4b)", () => {
  const { voz, fala } = falaDeTeste();
  const rand = sorteio(11);
  const ruido = Float64Array.from({ length: voz.length }, () => rand() * 2 - 1);
  const vozNoNivel = escalarAoPico(voz, -30);
  const quadros = quadrosMaisFracos(voz, fala, TAXA);
  const ruidoA = (snrDb: number) => misturar(vozNoNivel, ruido, snrDb, fala).ruidoNoNivel;
  const { ruidoNoNivel } = misturar(vozNoNivel, ruido, 0, fala);
  /**
   * Keep only speech from the weakest frames and zero the rest to reproduce what the filter would
   * remove.
   */
  const vozFraca = new Float64Array(vozNoNivel.length);
  for (const q of quadros) for (let i = q.inicio; i < q.fim; i++) vozFraca[i] = vozNoNivel[i] ?? 0;
  const naoFraco = (i: number) => vozFraca[i] === 0;

  it("mede contra a voz limpa: o filtro ideal (devolve a voz limpa) perde zero", async () => {
    expect((await medirSobRuido(vozNoNivel, ruidoNoNivel, quadros, 0, () => vozNoNivel)).mediaDb).toBeCloseTo(0, 6);
  });

  it("excludes residual noise from speech so no reduction yields zero loss", async () => {
    expect((await medirSobRuido(vozNoNivel, ruidoNoNivel, quadros, 0, (x) => x)).mediaDb).toBeCloseTo(0, 6);
  });

  it("fails a filter that removes noise and silences weak speech frames", async () => {
    const filtro = () => zerarQuadrosFracos(12)(vozNoNivel);
    expect((await medirSobRuido(vozNoNivel, ruidoNoNivel, quadros, 0, filtro)).mediaDb).toBeGreaterThan(LIMITE_PERDA_DB);
  });

  // The old metric counted residual noise as speech and let this filter pass at 15, 5, and 0 dB.
  for (const snrDb of [15, 5, 0]) {
    it(`o filtro que deixa o ruído e corta 6 dB da voz fraca reprova a ${snrDb} dB`, async () => {
      const k = 1 - 10 ** (-6 / 20);
      const filtro = (x: Float64Array) => x.map((v, i) => v - k * (vozFraca[i] ?? 0));
      const r = await medirSobRuido(vozNoNivel, ruidoA(snrDb), quadros, 0, filtro);
      expect(r.mediaDb).toBeCloseTo(6, 6);
    });

    it(`o filtro que corta 6 dB da mistura nos quadros fracos (voz e ruído) reprova a ${snrDb} dB`, async () => {
      const filtro = (x: Float64Array) => x.map((v, i) => (naoFraco(i) ? v : v * 10 ** (-6 / 20)));
      const r = await medirSobRuido(vozNoNivel, ruidoA(snrDb), quadros, 0, filtro);
      expect(r.mediaDb).toBeCloseTo(6, 6);
    });
  }

  it("filters speech with normal and inverted noise once each", async () => {
    const entradas: Float64Array[] = [];
    await medirSobRuido(vozNoNivel, ruidoNoNivel, quadros, 0, (x) => {
      entradas.push(x);
      return x;
    });
    expect(entradas).toHaveLength(2);
    const i = fala.inicio + 100;
    expect(entradas[0]?.[i]).toBeCloseTo((vozNoNivel[i] ?? 0) + (ruidoNoNivel[i] ?? 0), 9);
    expect(entradas[1]?.[i]).toBeCloseTo((vozNoNivel[i] ?? 0) - (ruidoNoNivel[i] ?? 0), 9);
  });

  it("usa o atraso dado: a voz limpa atrasada perde zero com o atraso certo", async () => {
    expect((await medirSobRuido(vozNoNivel, ruidoNoNivel, quadros, 160, () => atrasar(160)(vozNoNivel))).mediaDb).toBeCloseTo(0, 6);
  });
});

describe("chunk timing", () => {
  it("dá a média e o p99", () => {
    const v = Array.from({ length: 200 }, (_, i) => (i < 197 ? 1 : 10));
    const r = mediaEP99(v);
    expect(r.media).toBeCloseTo((197 + 30) / 200, 9);
    expect(r.p99).toBe(10);
    expect(mediaEP99(Array.from({ length: 100 }, (_, i) => i + 1)).p99).toBe(99);
  });
});
