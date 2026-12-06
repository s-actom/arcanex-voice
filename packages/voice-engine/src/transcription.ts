/**
 * Transcription of existing audio as a second pass after the real-time engine. The recorder
 * (`apps/voice/src/recording.ts`) writes stereo PCM16 WAV. The left channel is the caller and the
 * right channel is the agent. Send them separately to the provider and attribute each transcript to
 * its speaker on the timeline. The agent's engine handles transcription
 * (`VoiceEngine.transcription`). This module does not read the network or disk or log audio or text
 * belonging to a third-party data subject.
 */

/**
 * Both sides of the recording as separate mono WAV files. A channel with only digital silence
 * returns `null`.
 */
export interface RecordingSides {
  caller: Uint8Array | null;
  agent: Uint8Array | null;
  /** Recording duration. */
  seconds: number;
  /** Size of each side as mono WAV. Both sides have the same size. */
  sideBytes: number;
}

/**
 * Recorder WAV has 44 header bytes and 4 per frame for stereo PCM16. Each side has 44 header bytes
 * and 2 per frame.
 */
const HEADER_BYTES = 44;
/** Recorder sample rate, used to compute duration before reading the file. */
const RECORDER_SAMPLE_RATE = 8000;

/**
 * Computes channel size and duration from the recorder file size alone. Reject audio too large for
 * one provider request without loading it into memory. Return `null` when the file contains only a
 * header or less. `splitRecording` computes exact values later for WAV outside the recorder's
 * canonical format.
 */
export function recordingSideEstimate(fileBytes: number): { sideBytes: number; seconds: number } | null {
  if (fileBytes <= HEADER_BYTES) return null;
  const frames = Math.floor((fileBytes - HEADER_BYTES) / 4);
  return { sideBytes: HEADER_BYTES + frames * 2, seconds: frames / RECORDER_SAMPLE_RATE };
}

function monoWavHeader(dataBytes: number, sampleRate: number): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * Splits the recording into both sides. Return `null` if it is not the stereo PCM16 WAV written by
 * the recorder. Without both channels, the speaker cannot be identified and the code does not
 * guess.
 */
export function splitRecording(wav: Uint8Array): RecordingSides | null {
  const file = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  if (file.length < HEADER_BYTES || file.toString("ascii", 0, 4) !== "RIFF" || file.toString("ascii", 8, 12) !== "WAVE") return null;
  let format: { channels: number; sampleRate: number; bits: number; pcm: boolean } | null = null;
  let data: Buffer | null = null;
  // Walk the chunks. The recorder only writes `fmt ` and `data`, but a valid WAV can have others.
  for (let at = 12; at + 8 <= file.length; ) {
    const id = file.toString("ascii", at, at + 4);
    const size = file.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt " && size >= 16) {
      format = { pcm: file.readUInt16LE(body) === 1, channels: file.readUInt16LE(body + 2), sampleRate: file.readUInt32LE(body + 4), bits: file.readUInt16LE(body + 14) };
    } else if (id === "data") {
      data = file.subarray(body, Math.min(file.length, body + size));
      break;
    }
    at = body + size + (size % 2);
  }
  if (!format || !data || !format.pcm || format.channels !== 2 || format.bits !== 16 || format.sampleRate <= 0) return null;

  const { sampleRate } = format;
  const frames = Math.floor(data.length / 4);
  const caller = Buffer.alloc(frames * 2);
  const agent = Buffer.alloc(frames * 2);
  let callerSound = false;
  let agentSound = false;
  for (let frame = 0; frame < frames; frame += 1) {
    const left = data.readInt16LE(frame * 4);
    const right = data.readInt16LE(frame * 4 + 2);
    caller.writeInt16LE(left, frame * 2);
    agent.writeInt16LE(right, frame * 2);
    if (left !== 0) callerSound = true;
    if (right !== 0) agentSound = true;
  }
  // Shortcut: skip the request only for digital silence, such as a gap the recorder fills with
  // zeros. Line noise without speech still goes to the provider, which returns empty text. Revisit
  // if silent segments need to be skipped more broadly.
  const side = (pcm: Buffer, sound: boolean): Uint8Array | null => (sound ? new Uint8Array(Buffer.concat([monoWavHeader(pcm.length, sampleRate), pcm])) : null);
  return { caller: side(caller, callerSound), agent: side(agent, agentSound), seconds: frames / sampleRate, sideBytes: HEADER_BYTES + frames * 2 };
}
