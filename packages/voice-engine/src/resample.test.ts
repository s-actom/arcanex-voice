import { describe, expect, it } from "vitest";
import { pcm16ToUlaw, resample, ulawToPcm16 } from "./resample";

function tone(hz: number, rate: number, samples: number, amplitude = 10000): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  return pcm;
}

function rms(pcm: Buffer, skip = 0): number {
  let sum = 0;
  const count = pcm.length / 2 - skip * 2;
  for (let i = skip; i < pcm.length / 2 - skip; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / count);
}

/** Amplitude of a tone at `hz` using a one-bin DFT with a Hann window. */
function amplitude(pcm: Buffer, rate: number, hz: number): number {
  const count = pcm.length / 2;
  let re = 0;
  let im = 0;
  let weight = 0;
  for (let i = 0; i < count; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (count - 1));
    const sample = pcm.readInt16LE(i * 2) * w;
    re += sample * Math.cos((2 * Math.PI * hz * i) / rate);
    im += sample * Math.sin((2 * Math.PI * hz * i) / rate);
    weight += w;
  }
  return (2 * Math.hypot(re, im)) / weight;
}

const db = (ratio: number) => 20 * Math.log10(ratio);

/**
 * Measure residual level in dB relative to the tone. Subtract the least-squares sine and cosine fit at `hz`
 * to capture both imaging and chunk boundary artifacts.
 */
function residual(pcm: Buffer, rate: number, hz: number): number {
  const count = pcm.length / 2;
  let ss = 0;
  let cc = 0;
  let sc = 0;
  let ys = 0;
  let yc = 0;
  for (let i = 0; i < count; i++) {
    const s = Math.sin((2 * Math.PI * hz * i) / rate);
    const c = Math.cos((2 * Math.PI * hz * i) / rate);
    const y = pcm.readInt16LE(i * 2);
    ss += s * s;
    cc += c * c;
    sc += s * c;
    ys += y * s;
    yc += y * c;
  }
  const det = ss * cc - sc * sc;
  const a = (ys * cc - yc * sc) / det;
  const b = (yc * ss - ys * sc) / det;
  let error = 0;
  for (let i = 0; i < count; i++) {
    const fit = a * Math.sin((2 * Math.PI * hz * i) / rate) + b * Math.cos((2 * Math.PI * hz * i) / rate);
    error += (pcm.readInt16LE(i * 2) - fit) ** 2;
  }
  return db(Math.sqrt(error / count) / (Math.hypot(a, b) / Math.SQRT2));
}

/** Resample separate 20 ms chunks as in production (gemini-live and whatsapp-transport). */
function resampleIn20ms(pcm: Buffer, from: number, to: number): Buffer {
  const step = (from / 50) * 2;
  const parts: Buffer[] = [];
  for (let offset = 0; offset < pcm.length; offset += step) parts.push(resample(pcm.subarray(offset, offset + step), from, to));
  return Buffer.concat(parts);
}

describe("resample", () => {
  it("8k to 16k suppresses the image at 8000 - f by at least 40 dB relative to the tone", () => {
    for (const hz of [1000, 2000, 3000, 3400]) {
      const up = resample(tone(hz, 8000, 8000), 8000, 16000);
      const image = db(amplitude(up, 16000, 8000 - hz) / amplitude(up, 16000, hz));
      expect(image, `imagem de ${hz} Hz em ${8000 - hz} Hz`).toBeLessThanOrEqual(-40);
    }
  });

  it("8k to 16k loses at most 1 dB from 300 Hz to 3 kHz", () => {
    for (const hz of [300, 500, 1000, 1500, 2000, 2500, 3000]) {
      const up = resample(tone(hz, 8000, 8000), 8000, 16000);
      expect(db(amplitude(up, 16000, hz) / 10000), `tom de ${hz} Hz`).toBeGreaterThanOrEqual(-1);
    }
  });

  it("8k to 16k in 20 ms chunks suppresses imaging by at least 40 dB and boundary artifacts by at least 25 dB", () => {
    // This is the limit stated in the release fragment. The November 14 measurement found imaging from -45
    // to -64 dB and boundary artifacts from -26 to -42 dB.
    for (const hz of [300, 1000, 2000, 3000, 3400]) {
      const up = resampleIn20ms(tone(hz, 8000, 8000), 8000, 16000);
      const image = db(amplitude(up, 16000, 8000 - hz) / amplitude(up, 16000, hz));
      expect(image, `imagem de ${hz} Hz em ${8000 - hz} Hz, em pedaços de 20 ms`).toBeLessThanOrEqual(-40);
      expect(residual(up, 16000, hz), `resíduo fora do tom de ${hz} Hz, em pedaços de 20 ms`).toBeLessThanOrEqual(-25);
    }
  });

  it("times resampling 1 s of audio from 8k to 16k", () => {
    const second = tone(1000, 8000, 8000);
    const time = (run: () => void) => {
      for (let i = 0; i < 5; i++) run();
      const start = performance.now();
      for (let i = 0; i < 20; i++) run();
      return (performance.now() - start) / 20;
    };
    const up = time(() => resample(second, 8000, 16000));
    // Use a wide tolerance to catch only large regressions. Put the measured value in the PR (0.8 ms on
    // November 13).
    expect(up, `1 s de 8k para 16k levou ${up.toFixed(2)} ms`).toBeLessThan(100);
  });

  it("8k to 16k to 8k preserves the original sample count", () => {
    const original = tone(440, 8000, 801);
    const up = resample(original, 8000, 16000);
    expect(up.length / 2).toBe(1602);
    const back = resample(up, 16000, 8000);
    expect(Math.abs(back.length / 2 - 801)).toBeLessThanOrEqual(1);
  });

  it("24k to 8k produces one third of the samples", () => {
    expect(resample(tone(300, 24000, 2400), 24000, 8000).length / 2).toBe(800);
  });

  it("preserves an in-band tone and attenuates content that would alias when downsampling", () => {
    const inBand = resample(tone(1000, 24000, 4800), 24000, 8000);
    expect(rms(inBand, 50)).toBeGreaterThan(0.9 * (10000 / Math.SQRT2));
    // 7 kHz exceeds the 4 kHz Nyquist frequency of 8 kHz audio and would alias to 1 kHz at full amplitude
    // without filtering.
    const aliased = resample(tone(7000, 24000, 4800), 24000, 8000);
    expect(rms(aliased, 50)).toBeLessThan(0.05 * (10000 / Math.SQRT2));
  });

  it("returns unchanged audio at the same rate and returns empty for an empty buffer", () => {
    const original = tone(440, 8000, 160);
    expect(resample(original, 8000, 8000).equals(original)).toBe(true);
    expect(resample(Buffer.alloc(0), 24000, 8000).length).toBe(0);
  });

  it("rejects an invalid sample rate", () => {
    expect(() => resample(Buffer.alloc(4), 0, 8000)).toThrow(RangeError);
  });
});

describe("μ-law", () => {
  it("keeps round-trip error within the bound", () => {
    const samples = [0, 1, -1, 100, -100, 1000, -1000, 8000, -8000, 20000, -20000, 32635, -32635];
    const pcm = Buffer.alloc(samples.length * 2);
    samples.forEach((sample, i) => pcm.writeInt16LE(sample, i * 2));
    const ulaw = pcm16ToUlaw(pcm);
    expect(ulaw.length).toBe(samples.length);
    const back = ulawToPcm16(ulaw);
    samples.forEach((sample, i) => {
      // The μ-law quantization step increases with amplitude, up to about 3% of the value plus the floor.
      expect(Math.abs(back.readInt16LE(i * 2) - sample)).toBeLessThanOrEqual(Math.abs(sample) * 0.04 + 8);
    });
  });

  it("uses standard G.711 codes and clips to range without overflow", () => {
    expect(pcm16ToUlaw(Buffer.from(new Int16Array([0]).buffer))[0]).toBe(0xff);
    const extremes = ulawToPcm16(pcm16ToUlaw(Buffer.from(new Int16Array([32767, -32768]).buffer)));
    expect(extremes.readInt16LE(0)).toBe(32124);
    expect(extremes.readInt16LE(2)).toBe(-32124);
  });
});
