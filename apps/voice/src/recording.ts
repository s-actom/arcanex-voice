import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, statfs } from "node:fs/promises";
import path from "node:path";

/**
 * Final size and fingerprint of the saved recording. Compare an emailed or archived `.wav` against
 * the file recorded by this installation. A server administrator can change the stored file and
 * database fingerprint, so the comparison provides no independent proof against that administrator.
 * A failed fingerprint read returns `null`, leaving the recording saved and the reason in the
 * timeline.
 */
export type RecordingOutcome = { bytes: number; sha256: string | null; sha256Error?: string };

/**
 * Stream the already-closed file to compute its fingerprint. An hour can exceed 100 MB, so do not
 * allocate the whole file at call end.
 */
async function sha256Of(file: string): Promise<string> {
  const digest = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on("data", (bloco) => digest.update(bloco))
      .on("error", reject)
      .on("end", resolve);
  });
  return digest.digest("hex");
}

/**
 * Skip recording if the recordings directory has less free space than this. Recordings share disk
 * with PostgreSQL, where a full disk can stop the service. Keeping 1 GiB free reserves roughly 9
 * recording hours at 1,9 MB per minute for the database and ongoing calls.
 */
export const MIN_FREE_BYTES_TO_RECORD = 1024 ** 3;

// Audio older than this by the call clock can be written to disk. The margin accommodates caller
// audio delayed by the network.
const SETTLED_MS = 1000;
// Write in blocks of at least 1 s rather than every 20 ms chunk.
const FLUSH_MS = 1000;

/**
 * Buffered mono PCM16 for one side of the call, using absolute byte positions. Retain only the
 * portion that can still change. Append, trim, and consume work on the affected chunk size without
 * copying earlier audio.
 */
function track() {
  const chunks: Buffer[] = [];
  let start = 0; // Position of the first buffered byte.
  let end = 0; // End position of the written audio.
  return {
    get end(): number {
      return end;
    },
    /** Writes `pcm` at `at`, which is at or after the end. Fill any gap with silence. */
    append(at: number, pcm: Buffer): void {
      if (at > end) chunks.push(Buffer.alloc(at - end));
      chunks.push(pcm);
      end = Math.max(at, end) + pcm.length;
    },
    /** Removes anything past `at`. */
    truncate(at: number): void {
      let cut = end - Math.max(at, start);
      while (cut > 0) {
        const last = chunks.length - 1;
        const chunk = chunks[last] as Buffer;
        if (chunk.length <= cut) {
          chunks.pop();
          cut -= chunk.length;
          end -= chunk.length;
        } else {
          chunks[last] = chunk.subarray(0, chunk.length - cut);
          end -= cut;
          cut = 0;
        }
      }
    },
    /**
     * Consumes `bytes` from the start for channel `side` of `stereo`, filling missing data with
     * silence.
     */
    shift(stereo: Buffer, side: 0 | 2, bytes: number): void {
      let written = 0;
      while (written < bytes && chunks.length > 0) {
        const chunk = chunks[0] as Buffer;
        const take = Math.min(chunk.length, bytes - written);
        for (let i = 0; i < take; i += 2) stereo.writeInt16LE(chunk.readInt16LE(i), (written + i) * 2 + side);
        written += take;
        if (take === chunk.length) chunks.shift();
        else chunks[0] = chunk.subarray(take);
      }
      start += bytes;
      end = Math.max(end, start);
    },
  };
}

/**
 * Records stereo PCM16 WAV at the call rate (8 kHz for telephony), caller left and agent right.
 * Place audio against the call clock to preserve gaps and overlaps. Agent audio arrives faster than
 * realtime and is played at transport pace. Append it after the end of prior speech to match
 * playout. Interleave audio older than 1 s into chunked writes to `sink`. Keep only mutable audio
 * and agent speech awaiting playback in memory. Without `sink`, retain chunks for `wav()` to
 * assemble in tests.
 */
export function createRecorder(now: () => number, sink?: (stereo: Buffer) => void, sampleRate = 8000) {
  const BYTES_PER_MS = (sampleRate * 2) / 1000; // PCM16 mono
  const startedAt = now();
  const caller = track();
  const agent = track();
  const kept: Buffer[] = [];
  const write = sink ?? ((stereo: Buffer) => void kept.push(stereo));
  let flushed = 0;
  // After pausing, accept no new audio and flush what is buffered, including the caller's request.
  let paused = false;

  const bytesAt = (ms: number): number => Math.max(0, Math.floor((ms * BYTES_PER_MS) / 2) * 2);
  const elapsedBytes = (): number => bytesAt(now() - startedAt);

  function flush(upTo: number): void {
    const bytes = upTo - flushed;
    if (bytes <= 0) return;
    const stereo = Buffer.alloc(bytes * 2);
    caller.shift(stereo, 0, bytes);
    agent.shift(stereo, 2, bytes);
    flushed = upTo;
    write(stereo);
  }

  /** Writes remaining audio and reports its total byte count. */
  function end(): number {
    flush(Math.max(caller.end, agent.end));
    return flushed * 2;
  }

  function settle(): void {
    const settled = elapsedBytes() - bytesAt(SETTLED_MS);
    if (settled - flushed >= bytesAt(FLUSH_MS)) flush(settled);
  }

  return {
    caller(pcm: Buffer): void {
      if (paused) return;
      // Caller audio arrives in realtime. Fill network or mute gaps with silence.
      caller.append(Math.max(caller.end, elapsedBytes() - pcm.length), pcm);
      settle();
    },
    agent(pcm: Buffer): void {
      if (paused) return;
      agent.append(Math.max(agent.end, elapsedBytes()), pcm);
      settle();
    },
    /** On barge-in, discard agent audio the caller did not hear. */
    clear(): void {
      agent.truncate(elapsedBytes());
    },
    end,
    /**
     * Stops accepting audio and returns recorded byte count so far, including the caller's stop
     * request. Repeating the operation does not change it.
     */
    pause(): number {
      if (paused) return flushed * 2;
      paused = true;
      return end();
    },
    /** Completed WAV or `null` if no one spoke, available only without a `sink`. */
    wav(): Buffer | null {
      const bytes = end();
      return bytes === 0 ? null : Buffer.concat([wavHeader(bytes, sampleRate), ...kept]);
    },
  };
}

export type Recorder = ReturnType<typeof createRecorder>;

export interface Recording {
  caller(pcm: Buffer): void;
  agent(pcm: Buffer): void;
  clear(): void;
  /**
   * Stops recording while keeping everything said up to now. Resolve after pending blocks reach
   * disk so the caller can rely on the request being saved.
   */
  pause(): Promise<void>;
  /**
   * Closes the file. With audio and no failure, finalizes the header and renames `.part` to `.wav`.
   * Otherwise removes `.part`.
   */
  finish(): Promise<RecordingOutcome | false>;
}

/** Free space in the recordings directory, creating it if needed. */
export async function freeBytes(dir: string): Promise<number> {
  await mkdir(dir, { recursive: true });
  const info = await statfs(dir);
  return info.bavail * info.bsize;
}

/**
 * Write queue cap is 10 s of audio. At 8 kHz stereo PCM16 this is 32 kB per second, or 320 kB. A ~1
 * s block is ~32 kB and a healthy disk writes it in under 1 ms. Ten waiting blocks indicate the
 * disk has not sustained the stream for 10 s. Allow 10 s rather than 2 or 3 so a short VPS I/O
 * stall does not lose a recording. The 320 kB per call is five times the normal 64 kB buffer
 * (#102). At most 16 MB is queued for 50 stuck calls, rather than all their audio.
 */
export const MAX_QUEUED_AUDIO_SECONDS = 10;

/** Cause of a recording interrupted by a full disk, failed write, or write backlog. */
export type RecordingFailureReason = "disk_full" | "write_failed" | "disk_too_slow";

/**
 * Writes `<file>.part` with a provisional WAV header and zero sizes, then appends blocks in order.
 * Rename to `.wav` only when complete so readers cannot fetch a partial file. On an I/O failure or
 * excess backlog, stop immediately and call `onFailure` once. `finish` removes the `.part` and
 * throws.
 */
export async function startRecording(
  file: string,
  now: () => number,
  options: { sampleRate?: number; onFailure?: (reason: RecordingFailureReason, error: Error) => void } = {},
): Promise<Recording> {
  const { sampleRate = 8000, onFailure } = options;
  const maxQueuedBytes = MAX_QUEUED_AUDIO_SECONDS * sampleRate * 4;
  await mkdir(path.dirname(file), { recursive: true });
  const partial = `${file}.part`;
  const handle = await open(partial, "w", 0o640);
  let failure: Error | undefined;
  const fail = (reason: RecordingFailureReason, error: Error): void => {
    if (failure !== undefined) return;
    failure = error;
    onFailure?.(reason, error);
  };
  let writing: Promise<void> = Promise.resolve();
  let queuedBytes = 0;
  let closing = false;
  const append = (data: Buffer, at: number): void => {
    if (failure !== undefined) return;
    // Check the cap before each block during the call, so the queue can exceed it by at most one
    // block. Skip the check during finish: only buffered agent audio and header remain and no more
    // data will arrive.
    if (!closing && queuedBytes >= maxQueuedBytes) {
      return fail("disk_too_slow", new Error(`the disk did not keep up: more than ${MAX_QUEUED_AUDIO_SECONDS} s of audio waiting to be written`));
    }
    queuedBytes += data.length;
    writing = writing
      .then(async () => {
        if (failure === undefined) await handle.write(data, 0, data.length, at);
      })
      .catch((error: unknown) => {
        const full = error instanceof Error && "code" in error && error.code === "ENOSPC";
        fail(full ? "disk_full" : "write_failed", error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => {
        queuedBytes -= data.length;
      });
  };
  append(wavHeader(0, sampleRate), 0);
  let position = 44;
  const recorder = createRecorder(
    now,
    (stereo) => {
      append(stereo, position);
      position += stereo.length;
    },
    sampleRate,
  );

  let paused = false;
  return {
    // After failure, stop writing and release even the mutable audio still in memory.
    caller: (pcm) => {
      if (failure === undefined) recorder.caller(pcm);
    },
    agent: (pcm) => {
      if (failure === undefined) recorder.agent(pcm);
    },
    clear: () => recorder.clear(),
    async pause() {
      if (paused) return;
      paused = true;
      const bytes = recorder.pause();
      if (bytes > 0) append(wavHeader(bytes, sampleRate), 0);
      // The caller's stop request may be in the last queued block. Wait until it is written before
      // resolving.
      await writing;
    },
    async finish() {
      closing = true;
      const bytes = recorder.end();
      if (bytes > 0) append(wavHeader(bytes, sampleRate), 0);
      await writing;
      await handle.close();
      if (failure !== undefined || bytes === 0) {
        await rm(partial, { force: true });
        if (failure !== undefined) throw failure;
        return false;
      }
      await rename(partial, file);
      // Once the file is saved, a later check cannot make it a failed recording. Calculate size
      // from the 44-byte header and declared audio bytes without relying on `stat`. Fingerprinting
      // is additional evidence. If it fails, return `null` and report why in the log and timeline
      // (issue 278).
      const size = WAV_HEADER_BYTES + bytes;
      try {
        return { bytes: size, sha256: await sha256Of(file) };
      } catch (error) {
        return { bytes: size, sha256: null, sha256Error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/**
 * At voice startup before answering calls, delete `.part` files left by a process that crashed
 * mid-call. There is no active recording yet.
 */
export async function removePartialRecordings(dir: string): Promise<number> {
  const folders = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let removed = 0;
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    for (const name of await readdir(path.join(dir, folder.name))) {
      if (!name.endsWith(".wav.part")) continue;
      await rm(path.join(dir, folder.name, name), { force: true });
      removed += 1;
    }
  }
  return removed;
}

const WAV_HEADER_BYTES = 44;

function wavHeader(dataBytes: number, sampleRate: number): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // tamanho do bloco fmt
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(2, 22); // estéreo
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 4, 28); // bytes por segundo
  header.writeUInt16LE(4, 32); // bytes por quadro
  header.writeUInt16LE(16, 34); // bits por amostra
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}
