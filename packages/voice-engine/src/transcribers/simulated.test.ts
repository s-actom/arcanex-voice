import { describe, expect, it } from "vitest";
import { TranscriberOpenError, type TranscriptPiece, type Usage } from "../types";
import { createSimulatedTranscriber, setSimulatedTranscriptScript, type SimulatedTranscription } from "./simulated";
import simulated from "./simulated";

/** 20 ms of caller audio in 8 kHz mono PCM16. */
const frame = (): Buffer => Buffer.alloc(320);
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function open(options: Parameters<typeof createSimulatedTranscriber>[0] = {}) {
  let session: SimulatedTranscription | undefined;
  const transcriber = createSimulatedTranscriber({ ...options, onSession: (opened) => (session = opened) });
  const stream = await transcriber.connect({ language: "pt-BR", vocabulary: [] }, "");
  const pieces: TranscriptPiece[] = [];
  const usage: Usage[] = [];
  const errors: string[] = [];
  const closed: string[] = [];
  stream.on("piece", (piece) => pieces.push(piece));
  stream.on("usage", (increment) => usage.push(increment));
  stream.on("error", (error) => errors.push(error.message));
  stream.on("closed", (reason) => closed.push(reason));
  return { transcriber, stream, session, pieces, usage, errors, closed };
}

describe("simulated transcriber", () => {
  it("registers a local transcriber with no provider key or cost", async () => {
    expect(simulated).toMatchObject({ id: "simulated", keyless: true, provider: "none", processingLocation: { kind: "this-server" }, pricing: { centsPerMinute: 0 } });
    expect(await simulated.checkKey?.("")).toEqual({ result: "not_needed" });
  });

  it.each([
    ["en", "(caller speech)"],
    ["fr-FR", "(caller speech)"],
    ["pt-BR", "(fala de quem ligou)"],
    ["es-MX", "(habla de la persona que llama)"],
  ])("localizes the default transcript for %s", async (language, text) => {
    const stream = await simulated.connect({ language, vocabulary: [] }, "");
    const pieces: TranscriptPiece[] = [];
    stream.on("piece", (piece) => pieces.push(piece));
    stream.sendAudio(Buffer.alloc(16_000));
    await tick();
    expect(pieces.at(-1)).toMatchObject({ text, final: true });
    await stream.close();
  });

  it("replays scripted segments against the audio clock as their audio arrives, after the send call returns", async () => {
    const { stream, session, pieces } = await open({
      script: [
        { afterAudioMs: 40, text: "quero" },
        { afterAudioMs: 80, text: "quero marcar", alternatives: ["quero mar car"] },
        { afterAudioMs: 100, text: "quero marcar consulta", final: true },
        { afterAudioMs: 140, text: "amanhã" },
      ],
    });
    stream.sendAudio(frame());
    stream.sendAudio(frame());
    // The segment does not emit within the audio send call, matching a service that replies asynchronously.
    expect(pieces).toEqual([]);
    await tick();
    expect(pieces).toEqual([{ text: "quero", final: false, alternatives: [], startMs: 0, endMs: 40 }]);
    for (let i = 0; i < 5; i++) stream.sendAudio(frame());
    await tick();
    expect(pieces.slice(1)).toEqual([
      { text: "quero marcar", final: false, alternatives: ["quero mar car"], startMs: 0, endMs: 80 },
      { text: "quero marcar consulta", final: true, alternatives: [], startMs: 0, endMs: 100 },
      // The next segment starts where the previous final ended.
      { text: "amanhã", final: false, alternatives: [], startMs: 100, endMs: 140 },
    ]);
    expect(session?.audioBytes).toBe(7 * 320);
  });

  it("emits usage once on close with seconds of audio received", async () => {
    const { stream, usage, closed } = await open({ script: [] });
    for (let i = 0; i < 50; i++) stream.sendAudio(frame());
    await stream.close();
    await stream.close();
    expect(usage).toEqual([{ seconds: 1 }]);
    expect(closed).toEqual(["client"]);
  });

  it("`fail` ends the stream with error, usage, and `closed`, and no subsequent events", async () => {
    const { stream, pieces, usage, errors, closed } = await open({ script: [{ afterAudioMs: 20, text: "alô" }, { afterAudioMs: 40, fail: "serviço caiu" }, { afterAudioMs: 60, text: "nunca" }] });
    for (let i = 0; i < 3; i++) stream.sendAudio(frame());
    await tick();
    stream.sendAudio(frame());
    await tick();
    expect(pieces.map((piece) => piece.text)).toEqual(["alô"]);
    expect(errors).toEqual(["serviço caiu"]);
    expect(closed).toEqual(["failed"]);
    expect(usage).toEqual([{ seconds: 0.06 }]);
  });

  it("`refuse` rejects opening with a known reason", async () => {
    const transcriber = createSimulatedTranscriber({ refuse: "rejected" });
    const opening = transcriber.connect({ language: "pt-BR", vocabulary: [] }, "");
    await expect(opening).rejects.toBeInstanceOf(TranscriberOpenError);
    await expect(opening).rejects.toMatchObject({ result: "rejected" });
  });

  it("zod rejects malformed scripts and the global script applies to future sessions", async () => {
    expect(() => createSimulatedTranscriber({ script: [{ afterAudioMs: -1, text: "x" }] })).toThrow();
    expect(() => createSimulatedTranscriber({ refuse: "accepted" as never })).toThrow();
    expect(() => setSimulatedTranscriptScript([{ afterAudioMs: 0, text: "x", extra: true } as never])).toThrow();
    setSimulatedTranscriptScript([{ afterAudioMs: 20, text: "do global", final: true }]);
    try {
      const { stream, pieces } = await open();
      stream.sendAudio(frame());
      await tick();
      expect(pieces.map((piece) => piece.text)).toEqual(["do global"]);
    } finally {
      setSimulatedTranscriptScript(undefined);
    }
  });
});
