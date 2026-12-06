/** A taxa em que a linha toca: PCM16 mono a 8 kHz, a mesma do `SAMPLE_RATE` do processo de voz. */
export const RECORDED_SPEECH_SAMPLE_RATE = 8000;

/**
 * Reads a recorded speech WAV and extracts 8 kHz mono PCM16, the format played on the phone line.
 * This parser serves both system speech (`readRecordedSpeech` in the voice process) and keypad menu
 * announcements uploaded in the panel. Refuse other formats with a reason instead of playing noise.
 * `label` is included in the error message.
 */
export function parseRecordedSpeech(wav: Buffer, label: string): Buffer {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error(`${label} is not a WAV file`);
  let format: { pcm: boolean; channels: number; rate: number; bits: number } | null = null;
  for (let at = 12; at + 8 <= wav.length; ) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt ") {
      if (body + 16 > wav.length) break;
      format = { pcm: wav.readUInt16LE(body) === 1, channels: wav.readUInt16LE(body + 2), rate: wav.readUInt32LE(body + 4), bits: wav.readUInt16LE(body + 14) };
    }
    if (id === "data") {
      if (!format || !format.pcm || format.channels !== 1 || format.rate !== RECORDED_SPEECH_SAMPLE_RATE || format.bits !== 16) {
        throw new Error(`${label} is not PCM16 mono at ${RECORDED_SPEECH_SAMPLE_RATE} Hz`);
      }
      return wav.subarray(body, Math.min(wav.length, body + size));
    }
    at = body + size + (size % 2);
  }
  throw new Error(`${label} has no audio`);
}


/**
 * Inverse of `parseRecordedSpeech`. Wraps 8 kHz mono PCM16 in a WAV with a 44-byte header. The
 * panel uses this format to play the keypad menu announcement in its preview.
 */
export function recordedSpeechWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RECORDED_SPEECH_SAMPLE_RATE, 24);
  header.writeUInt32LE(RECORDED_SPEECH_SAMPLE_RATE * 2, 28); // bytes por segundo
  header.writeUInt16LE(2, 32); // bytes por quadro
  header.writeUInt16LE(16, 34); // bits por amostra
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
