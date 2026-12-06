import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Fs from "node:fs";
import { MAX_QUEUED_AUDIO_SECONDS, createRecorder, removePartialRecordings, startRecording, type RecordingFailureReason } from "./recording";

/** Inject a failure into the file read for the fingerprint. The rest of the file uses real `node:fs`. */
const leitura = vi.hoisted(() => ({ falha: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  return {
    ...real,
    createReadStream: ((...args: Parameters<typeof real.createReadStream>) => {
      const stream = real.createReadStream(...args);
      if (leitura.falha) queueMicrotask(() => stream.destroy(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" })));
      return stream;
    }) as typeof real.createReadStream,
  };
});

const frame = (value: number, ms = 20): Buffer => Buffer.alloc((ms * 16_000) / 1000, 0).fill(Buffer.from(Int16Array.of(value).buffer));
const channel = (wav: Buffer, side: 0 | 1): number[] => {
  const out: number[] = [];
  for (let i = 44 + side * 2; i < wav.length; i += 4) out.push(wav.readInt16LE(i));
  return out;
};

describe("call recording", () => {
  it("pausing on request retains existing audio, including the request itself, without recording anything afterward", () => {
    let t = 0;
    const rec = createRecorder(() => t);
    t = 20;
    rec.caller(frame(100)); // utterance in which the caller asked to stop recording
    const guardado = rec.pause();
    expect(guardado).toBeGreaterThan(0);
    t = 60;
    rec.caller(frame(300)); // spoken after the request and excluded from the file

    const wav = rec.wav();
    expect(wav).not.toBeNull();
    const left = channel(wav!, 0);
    expect(left).toContain(100);
    expect(left).not.toContain(300);
    // Stopping again does not change the stored audio.
    expect(rec.pause()).toBe(guardado);
  });

  it("stereo WAV at 8 kHz, with caller on the left and agent on the right, each on its original timeline", () => {
    let t = 0;
    const rec = createRecorder(() => t);
    t = 20;
    rec.caller(frame(100)); // 0–20 ms
    rec.agent(frame(200, 40)); // arrives at 20 ms and plays from 20 to 60 ms
    t = 60;
    rec.caller(frame(100)); // fills a 20 ms audio gap with silence

    const wav = rec.wav();
    expect(wav?.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav?.readUInt16LE(22)).toBe(2);
    expect(wav?.readUInt32LE(24)).toBe(8000);
    const left = channel(wav!, 0);
    const right = channel(wav!, 1);
    expect(left).toHaveLength(480); // 60 ms
    expect(left.slice(0, 160).every((s) => s === 100)).toBe(true);
    expect(left.slice(160, 320).every((s) => s === 0)).toBe(true);
    expect(left.slice(320).every((s) => s === 100)).toBe(true);
    expect(right.slice(0, 160).every((s) => s === 0)).toBe(true);
    expect(right.slice(160, 480).every((s) => s === 200)).toBe(true);
  });

  it("keeps burst agent audio in sequence and trims audio that did not play when interrupted", () => {
    let t = 0;
    const rec = createRecorder(() => t);
    rec.agent(frame(1, 100));
    rec.agent(frame(2, 100)); // with the same timestamp, plays after the first
    t = 150;
    rec.clear(); // caller interruption at 150 ms
    const right = channel(rec.wav()!, 1);
    expect(right).toHaveLength(1200); // 150 ms
    expect(right.slice(0, 800).every((s) => s === 1)).toBe(true);
    expect(right.slice(800).every((s) => s === 2)).toBe(true);
  });

  it("produces no recording without audio", () => {
    expect(createRecorder(() => 0).wav()).toBeNull();
  });

  it("keeps alignment and interruption trimming when blocks have already reached disk", () => {
    let t = 0;
    const blocks: Buffer[] = [];
    const rec = createRecorder(() => t, (stereo) => void blocks.push(stereo));
    for (; t < 10_000; t += 20) {
      rec.caller(frame(100));
      if (t === 2000) rec.agent(frame(200, 3000)); // 3 seconds of speech arrive together at 2 seconds
      if (t === 3000) rec.clear(); // and the caller interrupts at 3 seconds
    }
    expect(blocks.length).toBeGreaterThan(5); // writes during the call, before hang-up
    const bytes = rec.end();
    const data = Buffer.concat(blocks);
    expect(data.length).toBe(bytes);
    const left: number[] = [];
    const right: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      left.push(data.readInt16LE(i));
      right.push(data.readInt16LE(i + 2));
    }
    expect(left).toHaveLength(80_000); // 10 s
    expect(left.every((s) => s === 100)).toBe(true);
    expect(right.slice(0, 16_000).every((s) => s === 0)).toBe(true);
    expect(right.slice(16_000, 24_000).every((s) => s === 200)).toBe(true); // de 2 s a 3 s
    expect(right.slice(24_000).every((s) => s === 0)).toBe(true);
  });

  it("on a 30-minute call, does not copy already recorded audio and uses fixed-size blocks", () => {
    const concat = vi.spyOn(Buffer, "concat");
    let t = 0;
    let largest = 0;
    let written = 0;
    const rec = createRecorder(
      () => t,
      (stereo) => {
        largest = Math.max(largest, stereo.length);
        written += stereo.length;
      },
    );
    const caller = frame(100);
    const agent = frame(200);
    for (; t < 30 * 60_000; t += 20) {
      rec.caller(caller);
      rec.agent(agent);
    }
    rec.end();
    // A Buffer.concat of all audio so far would copy an ever larger buffer for each chunk.
    expect(concat).not.toHaveBeenCalled();
    // No block exceeds 2 seconds of stereo audio (64 kB), from utterance 1 through 90 000. The last block
    // holds only audio that could still change. This also bounds memory use.
    expect(largest).toBeLessThanOrEqual(64_000);
    expect(written).toBe(30 * 60 * 8000 * 4);
  });
});

/** Capture `write` for every file opened with `fs/promises`, which the recorder uses for each block. */
async function fileWrite(dir: string) {
  const probe = await open(path.join(dir, "probe"), "w");
  const prototype = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  await rm(path.join(dir, "probe"));
  const original = prototype.write;
  return Object.assign(vi.spyOn(prototype, "write"), { original });
}

/** The caller speaks from `from` to `to` ms. Let disk writes run after each second of call time. */
async function speak(recording: { caller(pcm: Buffer): void }, clock: { t: number }, to: number): Promise<void> {
  for (; clock.t < to; clock.t += 20) {
    recording.caller(frame(7));
    if (clock.t % 1000 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("recording to disk", () => {
  let dir = "";
  afterEach(async () => {
    vi.restoreAllMocks();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("writes a .part during the call and fixes the header before renaming it to .wav at the end", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    const file = path.join(dir, "org", "call.wav");
    let t = 0;
    const recording = await startRecording(file, () => t);
    for (; t < 3000; t += 20) recording.caller(frame(7));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await readdir(path.dirname(file))).toEqual(["call.wav.part"]);
    expect((await readFile(`${file}.part`)).length).toBeGreaterThan(44); // já há áudio no disco

    const desfecho = await recording.finish();
    expect(desfecho).toMatchObject({ bytes: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await readdir(path.dirname(file))).toEqual(["call.wav"]);
    const wav = await readFile(file);
    // The hash must match the file on disk to verify its integrity.
    if (desfecho === false) throw new Error("a gravação devia ter fechado");
    expect(createHash("sha256").update(wav).digest("hex")).toBe(desfecho.sha256);
    expect(desfecho.bytes).toBe(wav.length);
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    expect(wav.readUInt32LE(40)).toBe(150 * 320 * 2); // 3 s, dois canais
  });

  it("if fingerprinting fails, preserves the saved .wav with sha256 null (issue 278)", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    const file = path.join(dir, "org", "call.wav");
    let t = 0;
    const recording = await startRecording(file, () => t);
    for (; t < 3000; t += 20) recording.caller(frame(7));
    leitura.falha = true;
    try {
      const desfecho = await recording.finish();
      expect(desfecho).toEqual({ bytes: (await readFile(file)).length, sha256: null, sha256Error: "EIO: i/o error, read" });
    } finally {
      leitura.falha = false;
    }
    expect(await readdir(path.dirname(file))).toEqual(["call.wav"]);
  });

  it("without audio, removes the .part and leaves no .wav", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    const file = path.join(dir, "org", "call.wav");
    expect(await (await startRecording(file, () => 0)).finish()).toBe(false);
    expect(await readdir(path.dirname(file))).toEqual([]);
  });

  it("on voice restart, removes .part from a crashed process and keeps .wav files", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    await mkdir(path.join(dir, "org"));
    await writeFile(path.join(dir, "org", "a.wav.part"), "RIFF");
    await writeFile(path.join(dir, "org", "b.wav"), "RIFF");
    expect(await removePartialRecordings(dir)).toBe(1);
    expect(await readdir(path.join(dir, "org"))).toEqual(["b.wav"]);
    expect(await removePartialRecordings(path.join(dir, "nada"))).toBe(0);
  });

  it("reports a partial write failure immediately and only once, stops recording, and leaves no file", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    const file = path.join(dir, "org", "call.wav");
    const write = await fileWrite(dir);
    const failures: Array<[RecordingFailureReason, string]> = [];
    let t = 0;
    const recording = await startRecording(file, () => t, { onFailure: (reason, error) => void failures.push([reason, error.message]) });
    for (; t < 3000; t += 20) recording.caller(frame(7));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(failures).toEqual([]); // the header and first block reached disk
    const healthy = write.mock.calls.length;

    // O disco enche aos 3 s.
    write.mockRejectedValue(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
    for (; t < 6000; t += 20) recording.caller(frame(7));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(failures).toEqual([["disk_full", "ENOSPC: no space left on device, write"]]); // before the call ends
    const tried = write.mock.calls.length;
    expect(tried).toBe(healthy + 1);

    for (; t < 60_000; t += 20) recording.caller(frame(7)); // the call continues without recording
    await expect(recording.finish()).rejects.toThrow("ENOSPC");
    expect(write.mock.calls.length).toBe(tried); // neither later blocks nor the final header
    expect(failures).toHaveLength(1);
    expect(await readdir(path.dirname(file))).toEqual([]); // nem .wav, nem .part
  });

  it("a different write error records its own reason", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    const write = await fileWrite(dir);
    write.mockRejectedValue(Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" }));
    const failures: RecordingFailureReason[] = [];
    const recording = await startRecording(path.join(dir, "org", "call.wav"), () => 0, { onFailure: (reason) => void failures.push(reason) });
    await expect(recording.finish()).rejects.toThrow("EIO");
    expect(failures).toEqual(["write_failed"]);
  });

  it("when disk writes cannot keep up, stops recording at the queue cap, bounds the queue, and leaves no file", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    const file = path.join(dir, "org", "call.wav");
    const write = await fileWrite(dir);
    const failures: Array<[RecordingFailureReason, number]> = [];
    const clock = { t: 0 };
    const recording = await startRecording(file, () => clock.t, { onFailure: (reason) => void failures.push([reason, clock.t]) });
    await new Promise((resolve) => setTimeout(resolve, 10)); // writes the header to disk

    // Block the next disk write until the test releases it.
    let release: () => void = () => undefined;
    write.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ bytesWritten: 0 }))));
    await speak(recording, clock, 120_000);
    // Recording stops at the queue cap. Block 1 goes out at 2 seconds (1 seconds of buffer plus a 1-second
    // block). Each second of call time adds 1 second of audio to the queue during the call.
    expect(failures).toHaveLength(1);
    expect(failures[0]?.[0]).toBe("disk_too_slow");
    const failedAt = failures[0]?.[1] ?? 0;
    expect(failedAt).toBeGreaterThanOrEqual((MAX_QUEUED_AUDIO_SECONDS + 2) * 1000);
    expect(failedAt).toBeLessThanOrEqual((MAX_QUEUED_AUDIO_SECONDS + 3) * 1000);

    // When disk writes resume, discard the queue and send no more writes.
    const tried = write.mock.calls.length;
    release();
    await expect(recording.finish()).rejects.toThrow("did not keep up");
    expect(write.mock.calls.length).toBe(tried);
    expect(await readdir(path.dirname(file))).toEqual([]);
  });

  it("writes the full recording if disk latency stays within the queue limit", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recording-"));
    const file = path.join(dir, "org", "call.wav");
    const write = await fileWrite(dir);
    // Um disco em memória, que responde na hora, menos na escrita que o teste segura.
    const written: Array<{ at: number; data: Buffer }> = [];
    write.mockImplementation(async (data, _offset, _length, at) => {
      written.push({ at: Number(at), data: Buffer.from(data as Buffer) });
      return { bytesWritten: (data as Buffer).length };
    });
    const failures: RecordingFailureReason[] = [];
    const clock = { t: 0 };
    const recording = await startRecording(file, () => clock.t, { onFailure: (reason) => void failures.push(reason) });
    await new Promise((resolve) => setImmediate(resolve));
    let release: () => void = () => undefined;
    write.mockImplementationOnce(async (data, _offset, _length, at) => {
      await new Promise<void>((resolve) => (release = resolve));
      written.push({ at: Number(at), data: Buffer.from(data as Buffer) });
      return { bytesWritten: (data as Buffer).length };
    });
    // Block 1 goes out at 2 seconds. Keep its write blocked until 11 seconds, when 9 seconds of audio are
    // queued, below the cap.
    await speak(recording, clock, (MAX_QUEUED_AUDIO_SECONDS + 1) * 1000);
    release();
    await speak(recording, clock, 30_000);
    // With simulated disk, the real file stays empty but the outcome still reports a fingerprint.
    expect(await recording.finish()).toMatchObject({ bytes: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(failures).toEqual([]);
    const audio = written.filter((block) => block.at >= 44).reduce((sum, block) => sum + block.data.length, 0);
    expect(audio).toBe(30 * 8000 * 4);
    expect(written.at(-1)?.at).toBe(0); // the final header with the correct size
    expect(written.at(-1)?.data.readUInt32LE(40)).toBe(30 * 8000 * 4);
    expect(await readdir(path.dirname(file))).toEqual(["call.wav"]);
  });
});
