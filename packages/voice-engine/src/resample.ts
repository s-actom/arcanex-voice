function toSamples(pcm16: Buffer): Int16Array {
  const samples = new Int16Array(pcm16.length >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm16.readInt16LE(i * 2);
  return samples;
}

function toBuffer(samples: ArrayLike<number>): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] ?? 0))), i * 2);
  }
  return out;
}

/** Kernel half-width in input samples, corresponding to four cycles at the cutoff frequency. */
function kernelHalf(cutoff: number): number {
  return Math.ceil(4 / cutoff);
}

/**
 * Low-pass kernel: Hann-windowed sinc evaluated `t` input samples from center. `cutoff` is a
 * fraction of the input sample rate.
 */
function kernel(cutoff: number, half: number, t: number): number {
  const sinc = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t);
  return sinc * (0.5 + 0.5 * Math.cos((Math.PI * t) / (half + 1)));
}

/** At a boundary, repeat the first or last sample. Padding with silence would produce a click. */
function at(input: Int16Array, index: number): number {
  return input[Math.max(0, Math.min(input.length - 1, index))] ?? 0;
}

/** FIR low-pass filter (Hann-windowed sinc). `cutoff` is a fraction of the input sample rate. */
function lowPass(input: Int16Array, cutoff: number): Float64Array {
  const half = kernelHalf(cutoff);
  const taps = new Float64Array(half * 2 + 1);
  let sum = 0;
  for (let i = -half; i <= half; i++) {
    const tap = kernel(cutoff, half, i);
    taps[i + half] = tap;
    sum += tap;
  }
  const out = new Float64Array(input.length);
  for (let n = 0; n < input.length; n++) {
    let acc = 0;
    for (let k = -half; k <= half; k++) acc += at(input, n + k) * (taps[k + half] ?? 0);
    out[n] = acc / sum;
  }
  return out;
}

/**
 * Upsample with the same low-pass filter used for downsampling, evaluated between samples for
 * band-limited interpolation. Linear interpolation left mirrored images between the source and
 * target Nyquist rates. At 8 to 16 kHz, the image of 3 kHz at 5 kHz was only 7 dB down. Compute the
 * coefficients for each phase between samples once per call.
 */
function upsample(input: Int16Array, fromHz: number, toHz: number, length: number): Float64Array {
  const cutoff = 0.45;
  const half = kernelHalf(cutoff);
  const phases = new Map<number, { taps: Float64Array; sum: number }>();
  const out = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    // Split position i·from/to into an integer base sample and phase (remainder/to), using integers
    // so phases repeat exactly.
    const numerator = i * fromHz;
    const remainder = numerator % toHz;
    const base = Math.round((numerator - remainder) / toHz);
    const phase = remainder / toHz;
    let entry = phases.get(remainder);
    if (!entry) {
      // Taps for samples from base-half through base+half+1, at distance (phase - k) from the
      // position.
      const taps = new Float64Array(half * 2 + 2);
      let sum = 0;
      for (let k = -half; k <= half + 1; k++) {
        const tap = kernel(cutoff, half, phase - k);
        taps[k + half] = tap;
        sum += tap;
      }
      entry = { taps, sum };
      phases.set(remainder, entry);
    }
    let acc = 0;
    for (let k = -half; k <= half + 1; k++) acc += at(input, base + k) * (entry.taps[k + half] ?? 0);
    out[i] = acc / entry.sum;
  }
  return out;
}

/**
 * Resamples PCM16 LE mono by chunk. Both directions use a low-pass filter at 45% of the lower rate.
 * When downsampling, filter before decimation to prevent frequencies above the new Nyquist limit
 * from aliasing. When upsampling, filter during interpolation to prevent mirrored images above the
 * source Nyquist limit.
 */
export function resample(pcm16: Buffer, fromHz: number, toHz: number): Buffer {
  if (!(fromHz > 0) || !(toHz > 0)) throw new RangeError(`invalid sample rate: ${fromHz} -> ${toHz}`);
  const input = toSamples(pcm16);
  if (fromHz === toHz || input.length === 0) return toBuffer(input);
  const length = Math.round((input.length * toHz) / fromHz);
  if (toHz > fromHz) return toBuffer(upsample(input, fromHz, toHz, length));
  const source = lowPass(input, (0.45 * toHz) / fromHz);
  const out = new Float64Array(length);
  const step = fromHz / toHz;
  for (let i = 0; i < out.length; i++) {
    const position = i * step;
    const left = Math.min(Math.floor(position), source.length - 1);
    const right = Math.min(left + 1, source.length - 1);
    const a = source[left] ?? 0;
    out[i] = a + ((source[right] ?? 0) - a) * (position - left);
  }
  return toBuffer(out);
}

const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;

function encodeUlawSample(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.min(Math.abs(sample), ULAW_CLIP) + ULAW_BIAS;
  let exponent = 7;
  while (exponent > 0 && (magnitude & (0x80 << exponent)) === 0) exponent--;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

const ULAW_DECODE = Int16Array.from({ length: 256 }, (_, byte) => {
  const value = ~byte & 0xff;
  const magnitude = ((((value & 0x0f) << 3) + ULAW_BIAS) << ((value >> 4) & 0x07)) - ULAW_BIAS;
  return value & 0x80 ? -magnitude : magnitude;
});

/** PCM16 LE → G.711 μ-law (um byte por amostra). */
export function pcm16ToUlaw(pcm16: Buffer): Buffer {
  const out = Buffer.allocUnsafe(pcm16.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = encodeUlawSample(pcm16.readInt16LE(i * 2));
  return out;
}

/** G.711 μ-law → PCM16 LE. */
export function ulawToPcm16(ulaw: Buffer): Buffer {
  const out = Buffer.allocUnsafe(ulaw.length * 2);
  for (let i = 0; i < ulaw.length; i++) out.writeInt16LE(ULAW_DECODE[ulaw[i] ?? 0] ?? 0, i * 2);
  return out;
}
