// Browser call audio uses pure calculations without DOM for testing. The browser and voice process exchange
// mono PCM in 16 bits at 8000 Hz, using 20 ms frames.
export const VOICE_RATE = 8000;
export const FRAME_BYTES = 320;

/** Convert samples from -1 to 1 to 16-bit integers. Clamp overflow instead of letting it wrap. */
export function floatToPcm16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let index = 0; index < input.length; index += 1) {
    // Use the same scale in both directions (32768) for an exact round trip. Full-scale positive 1 fits in
    // 32767.
    const scaled = Math.round((input[index] ?? 0) * 32768);
    out[index] = Number.isNaN(scaled) ? 0 : Math.max(-32768, Math.min(32767, scaled));
  }
  return out;
}

export function pcm16ToFloat(input: Int16Array): Float32Array<ArrayBuffer> {
  const out = new Float32Array(input.length);
  for (let index = 0; index < input.length; index += 1) out[index] = (input[index] ?? 0) / 32768;
  return out;
}

/** Volume do bloco, de 0 a 1 (raiz da média dos quadrados). */
export function rms(input: Float32Array): number {
  if (input.length === 0) return 0;
  let sum = 0;
  for (const sample of input) sum += sample * sample;
  return Math.sqrt(sum / input.length);
}

// Hamming-windowed sinc low-pass filter with a gain of 1 at zero frequency.
function lowPassTaps(cutoffRatio: number, length = 95): Float32Array {
  const taps = new Float32Array(length);
  const middle = (length - 1) / 2;
  let sum = 0;
  for (let n = 0; n < length; n += 1) {
    const x = n - middle;
    const sinc = x === 0 ? 2 * cutoffRatio : Math.sin(2 * Math.PI * cutoffRatio * x) / (Math.PI * x);
    const tap = sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (length - 1)));
    taps[n] = tap;
    sum += tap;
  }
  return taps.map((tap) => tap / sum);
}

/**
 * Resample a stream one block at a time. Preserve state between blocks so the joined output matches the
 * one-shot conversion, without clicks at boundaries.
 *
 * Downsampling (typically 48000 to 8000 for a microphone) first applies a low-pass filter. Without it,
 * frequencies over 4000 Hz alias into the voice band as noise.
 */
export function createResampler(fromRate: number, toRate: number): (input: Float32Array) => Float32Array<ArrayBuffer> {
  const taps = toRate < fromRate ? lowPassTaps((0.45 * toRate) / fromRate) : null;
  let history = new Float32Array(taps ? taps.length - 1 : 0);
  let last = 0;
  // Position of the next output sample in fractions of 1/toRate input sample, stored as an integer. Repeated
  // floating-point additions of 1/6 can drift by a sample. 0 is `last`, the last sample of the previous
  // block.
  let phase = 0;

  return (input) => {
    let signal = input;
    if (taps) {
      const joined = new Float32Array(history.length + input.length);
      joined.set(history);
      joined.set(input, history.length);
      signal = new Float32Array(input.length);
      for (let n = 0; n < input.length; n += 1) {
        let sum = 0;
        for (let k = 0; k < taps.length; k += 1) sum += (taps[k] ?? 0) * (joined[n + taps.length - 1 - k] ?? 0);
        signal[n] = sum;
      }
      history = joined.slice(joined.length - history.length);
    }

    const out: number[] = [];
    while (Math.floor(phase / toRate) < signal.length) {
      const index = Math.floor(phase / toRate);
      const fraction = (phase % toRate) / toRate;
      const before = index === 0 ? last : (signal[index - 1] ?? 0);
      out.push(before * (1 - fraction) + (signal[index] ?? 0) * fraction);
      phase += fromRate;
    }
    if (signal.length > 0) last = signal[signal.length - 1] ?? 0;
    phase -= signal.length * toRate;
    return Float32Array.from(out);
  };
}

/** Junta amostras até fechar quadros de exatamente `frameBytes` (little-endian); o resto espera o próximo bloco. */
export function createFramer(frameBytes = FRAME_BYTES): (samples: Int16Array) => ArrayBuffer[] {
  const frameSamples = frameBytes / 2;
  let pending: number[] = [];
  return (samples) => {
    pending.push(...samples);
    const frames: ArrayBuffer[] = [];
    while (pending.length >= frameSamples) {
      const frame = new DataView(new ArrayBuffer(frameBytes));
      for (let index = 0; index < frameSamples; index += 1) frame.setInt16(index * 2, pending[index] ?? 0, true);
      frames.push(frame.buffer);
      pending = pending.slice(frameSamples);
    }
    return frames;
  };
}

/** Read little-endian PCM in 16 bits from chunks of any size. Hold a trailing byte until its pair arrives. */
export function createPcmDecoder(): (chunk: ArrayBuffer) => Int16Array {
  let dangling: number | undefined;
  return (chunk) => {
    let bytes = new Uint8Array(chunk);
    if (dangling !== undefined) {
      const joined = new Uint8Array(bytes.length + 1);
      joined[0] = dangling;
      joined.set(bytes, 1);
      bytes = joined;
      dangling = undefined;
    }
    if (bytes.length % 2 === 1) dangling = bytes[bytes.length - 1];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length - (bytes.length % 2));
    const out = new Int16Array(view.byteLength / 2);
    for (let index = 0; index < out.length; index += 1) out[index] = view.getInt16(index * 2, true);
    return out;
  };
}
