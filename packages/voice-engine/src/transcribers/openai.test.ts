import { afterEach, describe, expect, it } from "vitest";
import { expireAtOnce, startFakeHttp } from "../testing/fake-http";
import { startFakeProvider } from "../testing/fake-provider";
import { pcm16ToUlaw } from "../resample";
import { TranscriberOpenError, type StreamingTranscription, type TranscriptPiece, type Usage } from "../types";
import transcriber from "./openai";

type Fake = Awaited<ReturnType<typeof startFakeProvider>>;
let fake: Fake | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
});

const CONFIG = { language: "pt-BR", vocabulary: ["Dra. Lívia", "Clínica Sorriso"] };

/** Open transcription on the stub server and confirm its session as the real server does. */
async function open(config = CONFIG) {
  fake = await startFakeProvider();
  const opening = transcriber.connect(config, "chave-inventada", { baseUrl: fake.url });
  const update = await fake.waitFor((message) => message.type === "session.update");
  fake.send({ type: "session.updated", session: {} });
  const session = await opening;
  return { session, update, log: record(session) };
}

function record(session: StreamingTranscription) {
  const pieces: TranscriptPiece[] = [];
  const usage: Usage[] = [];
  const errors: Error[] = [];
  const closed: string[] = [];
  session.on("piece", (piece) => pieces.push(piece));
  session.on("usage", (line) => usage.push(line));
  session.on("error", (error) => errors.push(error));
  session.on("closed", (reason) => closed.push(reason));
  return { pieces, usage, errors, closed };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 2000; turn++) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`não aconteceu: ${what}`);
}

/** Server events for one caller turn: start, stop, and committed item. */
function turn(id: string, startMs: number, endMs: number): void {
  fake?.send({ type: "input_audio_buffer.speech_started", audio_start_ms: startMs, item_id: id });
  fake?.send({ type: "input_audio_buffer.speech_stopped", audio_end_ms: endMs, item_id: id });
  fake?.send({ type: "input_audio_buffer.committed", item_id: id, previous_item_id: null });
}
const delta = (id: string, text: string) => fake?.send({ type: "conversation.item.input_audio_transcription.delta", item_id: id, content_index: 0, delta: text });
const completed = (id: string, transcript: string, usage?: unknown) =>
  fake?.send({ type: "conversation.item.input_audio_transcription.completed", item_id: id, content_index: 0, transcript, ...(usage === undefined ? {} : { usage }) });

describe("OpenAI streaming transcription (slice 6, interim component)", () => {
  it("runs off-server with a per-minute rate and the OpenAI Realtime engine key", () => {
    expect(transcriber.id).toBe("openai");
    expect(transcriber.processingLocation).toEqual({ kind: "undeclared" });
    expect(transcriber.keyless).toBeUndefined();
    expect(transcriber.keySetting).toBe("engine.openai-realtime.api_key");
    expect(transcriber.pricing.centsPerMinute).toBe(0.3);
    expect(transcriber.pricing.source).toMatch(/^https:\/\/developers\.openai\.com\//);
  });

  it("opens transcription with the key header, 8 kHz μ-law, model, language, and vocabulary", async () => {
    const { session, update } = await open();
    expect(fake?.request.authorization).toBe("Bearer chave-inventada");
    expect(update).toEqual({
      type: "session.update",
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            transcription: { model: "gpt-4o-mini-transcribe", language: "pt", prompt: "Names and terms that may appear: Dra. Lívia, Clínica Sorriso." },
            turn_detection: { type: "server_vad", silence_duration_ms: 500 },
          },
        },
      },
    });
    await session.close();
  });

  it("sends no `prompt` with an empty vocabulary", async () => {
    const { session, update } = await open({ language: "es-MX", vocabulary: [] });
    expect((update.session as { audio: { input: { transcription: unknown } } }).audio.input.transcription).toEqual({ model: "gpt-4o-mini-transcribe", language: "es" });
    await session.close();
  });

  it("sends the entire caller audio as base64 μ-law", async () => {
    const { session } = await open();
    const pcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) pcm.writeInt16LE((i * 97) % 2000 - 1000, i * 2);
    session.sendAudio(pcm);
    const append = await fake!.waitFor((message) => message.type === "input_audio_buffer.append");
    expect(Buffer.from(append.audio as string, "base64")).toEqual(pcm16ToUlaw(pcm));
    await session.close();
  });

  it("accumulates `delta` in partials and returns final text with speech start and end excluding provider wait silence", async () => {
    const { session, log } = await open();
    turn("i1", 300, 2100);
    delta("i1", "Quero");
    delta("i1", " marcar");
    completed("i1", "Quero marcar.", { type: "tokens", input_tokens: 40, output_tokens: 6, total_tokens: 46 });
    await until(() => log.pieces.some((piece) => piece.final), "o final");
    expect(log.pieces).toEqual([
      { text: "Quero", final: false, alternatives: [], startMs: 300, endMs: 1600 },
      { text: "Quero marcar", final: false, alternatives: [], startMs: 300, endMs: 1600 },
      { text: "Quero marcar.", final: true, alternatives: [], startMs: 300, endMs: 1600 },
    ]);
    expect(log.usage).toEqual([{ inputTokens: 40, outputTokens: 6 }]);
    await session.close();
  });

  it("prices reported tokens or duration, and without `usage` estimates from the item’s speech seconds", async () => {
    const { session, log } = await open();
    turn("i1", 0, 1500);
    completed("i1", "Um.", { type: "duration", seconds: 1.5 });
    turn("i2", 2000, 4500);
    completed("i2", "Dois.");
    await until(() => log.usage.length === 2, "os dois consumos");
    expect(log.usage).toEqual([{ seconds: 1.5 }, { seconds: 2.5 }]);
    await session.close();
  });

  it("keeps item order by holding the second item’s partial until the first is final", async () => {
    const { session, log } = await open();
    turn("i1", 0, 1000);
    turn("i2", 1200, 2400);
    delta("i2", "Terça");
    delta("i1", "Oi");
    completed("i2", "Terça.");
    // The second item finished first but cannot emit until the first is final.
    await until(() => log.pieces.length === 1, "o parcial do primeiro");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log.pieces.map((piece) => `${piece.final ? "final" : "parcial"} ${piece.text}`)).toEqual(["parcial Oi"]);
    completed("i1", "Oi.");
    await until(() => log.pieces.length === 3, "os dois finais");
    expect(log.pieces.map((piece) => `${piece.final ? "final" : "parcial"} ${piece.text}`)).toEqual(["parcial Oi", "final Oi.", "final Terça."]);
    await session.close();
  });

  it("a failed item emits a nonfatal `error` and an empty final", async () => {
    const { session, log } = await open();
    turn("i1", 0, 1000);
    delta("i1", "Ah");
    fake?.send({ type: "conversation.item.input_audio_transcription.failed", item_id: "i1", content_index: 0, error: { message: "boom" } });
    await until(() => log.pieces.some((piece) => piece.final), "o final vazio");
    expect(log.pieces.at(-1)).toMatchObject({ text: "", final: true });
    expect(log.errors).toHaveLength(1);
    expect(log.closed).toEqual([]);
    await session.close();
  });

  describe("vocabulary echo (DESA-588)", () => {
    const ECHO_CONFIG = { language: "pt-BR", vocabulary: ["Helena", "Clínica Aurélia", "botox", "Dra. Camila Duarte", "preenchimento labial"] };

    /** About 2 s of seeded noise at 8 kHz PCM16, simulating ambiguous audio that can produce an echo. */
    function noise(seed: number): Buffer[] {
      let state = seed;
      const chunks: Buffer[] = [];
      for (let chunk = 0; chunk < 100; chunk++) {
        const pcm = Buffer.alloc(320);
        for (let i = 0; i < 160; i++) {
          state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
          pcm.writeInt16LE((state % 1200) - 600, i * 2);
        }
        chunks.push(pcm);
      }
      return chunks;
    }

    it("marks an echo as an empty final without its text, stops partials when the first matching delta arrives, and emits cost", async () => {
      const { session, log } = await open(ECHO_CONFIG);
      for (const chunk of noise(588)) session.sendAudio(chunk);
      await fake!.waitFor((message) => message.type === "input_audio_buffer.append");
      turn("i1", 0, 2000);
      delta("i1", "Helena, ");
      delta("i1", "Clínica Aurélia, ");
      // At the third term in list order, classify it as echo and suppress later output.
      delta("i1", "botox, ");
      delta("i1", "Dra. Camila Duarte.");
      completed("i1", "Helena, Clínica Aurélia, botox, Dra. Camila Duarte.", { type: "tokens", input_tokens: 120, output_tokens: 14, total_tokens: 134 });
      await until(() => log.pieces.some((piece) => piece.final), "o final");
      expect(log.pieces).toEqual([
        { text: "Helena, ", final: false, alternatives: [], startMs: 0, endMs: 1500 },
        { text: "Helena, Clínica Aurélia, ", final: false, alternatives: [], startMs: 0, endMs: 1500 },
        { text: "", final: true, alternatives: [], startMs: 0, endMs: 1500, discarded: { reason: "echoed_vocabulary", words: 7 } },
      ]);
      expect(log.pieces.filter((piece) => piece.final && piece.text !== "")).toEqual([]);
      expect(log.usage).toEqual([{ inputTokens: 120, outputTokens: 14 }]);
      expect(log.errors).toEqual([]);
      await session.close();
    });

    it("an echoed prompt prefix queued behind another item emits no partial even when its turn arrives", async () => {
      const { session, log } = await open(ECHO_CONFIG);
      turn("i1", 0, 1000);
      turn("i2", 1200, 3400);
      delta("i1", "Oi");
      delta("i2", "Names and terms that may appear: Helena.");
      completed("i1", "Oi.");
      await until(() => log.pieces.filter((piece) => piece.final).length === 1, "o final do primeiro");
      completed("i2", "Names and terms that may appear: Helena.");
      await until(() => log.pieces.filter((piece) => piece.final).length === 2, "o final do segundo");
      expect(log.pieces.map((piece) => `${piece.final ? "final" : "parcial"} ${piece.text}${piece.discarded ? ` (${piece.discarded.reason})` : ""}`)).toEqual([
        "parcial Oi",
        "final Oi.",
        "final  (echoed_vocabulary)",
      ]);
      expect(log.usage).toHaveLength(2);
      await session.close();
    });

    it("passes genuine speech containing vocabulary terms through normally", async () => {
      const { session, log } = await open(ECHO_CONFIG);
      turn("i1", 0, 2000);
      delta("i1", "Quero marcar botox");
      completed("i1", "Quero marcar botox com a Dra. Camila Duarte");
      await until(() => log.pieces.some((piece) => piece.final), "o final");
      expect(log.pieces).toEqual([
        { text: "Quero marcar botox", final: false, alternatives: [], startMs: 0, endMs: 1500 },
        { text: "Quero marcar botox com a Dra. Camila Duarte", final: true, alternatives: [], startMs: 0, endMs: 1500 },
      ]);
      await session.close();
    });
  });

  it("server error leaves the session open, while a connection drop emits `error` and `closed`", async () => {
    const { log } = await open();
    fake?.send({ type: "error", error: { type: "invalid_request_error", code: "x", message: "y" } });
    await until(() => log.errors.length === 1, "o erro");
    expect(log.closed).toEqual([]);
    fake?.drop();
    await until(() => log.closed.length === 1, "a queda");
    expect(log.closed).toEqual(["socket_closed"]);
    expect(log.errors).toHaveLength(2);
  });

  it("client close emits `closed(\"client\")` once without an error", async () => {
    const { session, log } = await open();
    await session.close();
    await session.close();
    await until(() => log.closed.length === 1, "o fechamento");
    expect(log.closed).toEqual(["client"]);
    expect(log.errors).toEqual([]);
  });

  it.each([
    [401, "rejected"],
    [403, "rejected"],
    [429, "rate_limited"],
    [500, "provider_error"],
  ] as const)("handshake refusal with %i yields a typed open error (%s)", async (status, result) => {
    fake = await startFakeProvider({ rejectUpgrade: status });
    const error = await transcriber.connect(CONFIG, "chave", { baseUrl: fake.url }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TranscriberOpenError);
    expect((error as TranscriberOpenError).result).toBe(result);
  });

  it.each([
    ["invalid_api_key", "invalid_request_error", "rejected"],
    ["insufficient_quota", "insufficient_quota", "no_credit"],
    ["unsupported_country_region_territory", "invalid_request_error", "region_unavailable"],
  ] as const)("error before session confirmation rejects opening (%s to %s)", async (code, type, result) => {
    fake = await startFakeProvider();
    const opening = transcriber.connect(CONFIG, "chave", { baseUrl: fake.url });
    await fake.waitFor((message) => message.type === "session.update");
    fake.send({ type: "error", error: { code, type, message: "recusado" } });
    const error = await opening.catch((caught: unknown) => caught);
    expect((error as TranscriberOpenError).result).toBe(result);
  });

  it("an accepted connection without session confirmation times out without using the real clock", async () => {
    fake = await startFakeProvider();
    const error = await transcriber.connect(CONFIG, "chave", { baseUrl: fake.url, schedule: expireAtOnce }).catch((caught: unknown) => caught);
    expect((error as TranscriberOpenError).result).toBe("unreachable");
  });

  it("a stopped provider is `unreachable`", async () => {
    fake = await startFakeProvider();
    const url = fake.url;
    await fake.stop();
    fake = undefined;
    const error = await transcriber.connect(CONFIG, "chave", { baseUrl: url }).catch((caught: unknown) => caught);
    expect((error as TranscriberOpenError).result).toBe("unreachable");
  });

  it("the key check reads the model without generating output", async () => {
    const http = await startFakeHttp();
    try {
      http.respond({ status: 200, body: { id: "gpt-4o-mini-transcribe", object: "model", created: 1, owned_by: "system" } });
      expect(await transcriber.checkKey?.("chave", { baseUrl: http.url })).toEqual({ result: "accepted", model: "gpt-4o-mini-transcribe" });
      expect(http.requests[0]).toMatchObject({ method: "GET", url: "/models/gpt-4o-mini-transcribe" });
      expect(http.requests[0]?.headers.authorization).toBe("Bearer chave");
      http.respond({ status: 429, body: { error: { code: "insufficient_quota", type: "insufficient_quota" } } });
      expect((await transcriber.checkKey?.("chave", { baseUrl: http.url }))?.result).toBe("no_credit");
    } finally {
      await http.stop();
    }
  });
});
