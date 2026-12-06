import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceSession, VoiceSessionConfig } from "../types";
import defaultEngine, { createSimulatedEngine, setSimulatedScript, SIMULATED_PREFIX, type SimulatedScript, type SimulatedSession } from "./simulated";

const config: VoiceSessionConfig = { instructions: "Você é a recepção.", language: "pt-BR", tools: [] };
const audio = (ms: number): Buffer => Buffer.alloc(ms * 16);

/** Manual scheduler lets the test advance the script without a clock. */
function manualScheduler() {
  const queue: Array<() => void> = [];
  return {
    schedule: (task: () => void) => void queue.push(task),
    flush() {
      for (let task = queue.shift(); task; task = queue.shift()) task();
    },
  };
}

function record(session: VoiceSession): string[] {
  const log: string[] = [];
  session.on("transcript", (turn) => log.push(`${turn.speaker}: ${turn.text}`));
  session.on("audio", (pcm) => {
    if (log.at(-1)?.startsWith("audio ")) log[log.length - 1] = `audio ${Number(log.at(-1)?.slice(6)) + pcm.length}`;
    else log.push(`audio ${pcm.length}`);
  });
  session.on("toolCall", (call) => log.push(`tool ${call.id} ${call.name} ${JSON.stringify(call.args)}`));
  session.on("usage", (usage) => log.push(`usage ${usage.seconds}`));
  session.on("error", (error) => log.push(`error ${error.message}`));
  session.on("closed", (reason) => log.push(`closed ${reason}`));
  return log;
}

afterEach(() => setSimulatedScript(undefined));

describe("simulated voice engine", () => {
  it("reports that it needs no provider key without opening a connection", async () => {
    expect(await defaultEngine.checkKey("qualquer")).toEqual({ result: "not_needed" });
  });

  it.each([
    ["en-US", "This is the Arcanex Voice simulator."],
    ["fr-FR", "This is the Arcanex Voice simulator."],
    ["pt-PT", "Este é o motor simulado do Arcanex Voice."],
    ["es-MX", "Este es el simulador de Arcanex Voice."],
  ])("localizes the default script for %s", async (language, speech) => {
    const scheduler = manualScheduler();
    const engine = createSimulatedEngine({ schedule: scheduler.schedule });
    const session = await engine.connect({ ...config, language }, "");
    const log = record(session);
    scheduler.flush();
    session.sendAudio(audio(1000));
    scheduler.flush();
    expect(log).toEqual(expect.arrayContaining([expect.stringContaining(`agent: ${speech}`)]));
  });

  it("runs the full script with say, expectUserAudio, a blocking toolCall, and fail", async () => {
    const scheduler = manualScheduler();
    const engine = createSimulatedEngine({ schedule: scheduler.schedule });
    setSimulatedScript([
      { say: "Olá" },
      { expectUserAudio: 100, text: "quero remarcar" },
      { toolCall: { name: "request_approval", args: { question: "pode?" } } },
      { say: "Feito" },
      { fail: "motor caiu" },
    ]);
    const session = await engine.connect(config, "");
    const log = record(session);

    scheduler.flush();
    // "Olá" = 3 caracteres x 50 ms = 150 ms -> 8 quadros de 20 ms (320 bytes cada).
    expect(log).toEqual(["agent: Olá", "audio 2560"]);

    session.sendAudio(audio(60));
    scheduler.flush();
    expect(log).toHaveLength(2);
    session.sendAudio(audio(40));
    scheduler.flush();
    expect(log.slice(2)).toEqual(["user: quero remarcar", 'tool sim-1 request_approval {"question":"pode?"}']);

    // Wait for the result with the matching ID. More audio or a wrong ID cannot unblock the script.
    session.sendAudio(audio(500));
    session.sendToolResult("outro-id", {});
    scheduler.flush();
    expect(log.slice(4)).toEqual(["error simulated: result for a tool call that is not pending: outro-id"]);

    session.sendToolResult("sim-1", { ok: true });
    scheduler.flush();
    // "Feito" = 250 ms -> 13 quadros. Total: 160 + 260 ms falados + 600 ms recebidos = 1,02 s.
    expect(log.slice(5)).toEqual(["agent: Feito", "audio 4160", "usage 1.02", "error motor caiu", "closed failed"]);

    await session.close();
    scheduler.flush();
    expect(log.filter((line) => line.startsWith("closed"))).toEqual(["closed failed"]);
  });

  it("accepts the script in config.instructions and speaks the greeting first", async () => {
    const scheduler = manualScheduler();
    const engine = createSimulatedEngine({ schedule: scheduler.schedule });
    const script: SimulatedScript = [{ say: "Tchau" }, { end: true }];
    const session = await engine.connect(
      { ...config, instructions: SIMULATED_PREFIX + JSON.stringify(script), greeting: "Bom dia" },
      "",
    );
    const log = record(session);
    scheduler.flush();
    expect(log.filter((line) => !line.startsWith("audio"))).toEqual(["agent: Bom dia", "agent: Tchau", "usage 0.62", "closed ended"]);
  });

  it("without end, keeps the session open, speaks say() outside the script, and makes close() idempotent", async () => {
    const scheduler = manualScheduler();
    const engine = createSimulatedEngine({ schedule: scheduler.schedule });
    setSimulatedScript([{ say: "Oi" }]);
    const session = await engine.connect(config, "");
    const log = record(session);
    scheduler.flush();
    session.say("Esta ligação é gravada");
    scheduler.flush();
    expect(log.filter((line) => !line.startsWith("audio"))).toEqual(["agent: Oi", "agent: Esta ligação é gravada"]);
    await session.close();
    await session.close();
    expect(log.filter((line) => line.startsWith("closed"))).toEqual(["closed client"]);
  });

  it("rejects an invalid script", async () => {
    await expect(defaultEngine.connect({ ...config, instructions: `${SIMULATED_PREFIX}[{"dance":1}]` }, "")).rejects.toThrow();
    expect(() => setSimulatedScript([{ expectUserAudio: -5 }])).toThrow();
  });

  it("with the default scheduler, advances without any key", async () => {
    expect(defaultEngine.keyless).toBe(true);
    const session = await defaultEngine.connect({ ...config, instructions: `${SIMULATED_PREFIX}[{"say":"Oi"},{"end":true}]` }, "");
    const log = record(session);
    await new Promise<void>((resolve) => session.on("closed", () => resolve()));
    expect(log.at(-1)).toBe("closed ended");
  });

  it("scripted caller speech emits callerActivity with words and records closeCallerTurn", async () => {
    const scheduler = manualScheduler();
    const engine = createSimulatedEngine({ schedule: scheduler.schedule });
    setSimulatedScript([{ expectUserAudio: 40, text: "alô" }, { say: "Oi" }]);
    const session = await engine.connect(config, "");
    const signals: Array<{ words: boolean }> = [];
    session.on("callerActivity", (signal) => signals.push(signal));
    scheduler.flush();
    session.sendAudio(audio(20));
    session.sendAudio(audio(20));
    scheduler.flush();
    // Ignore incoming audio as scripted speech outside the caller’s turn.
    session.sendAudio(audio(20));
    expect(signals).toEqual([{ words: true }, { words: true }]);

    session.closeCallerTurn();
    expect((session as SimulatedSession).callerTurnsClosed).toBe(1);
  });
  describe("guidance (guide and sayGuided)", () => {
    it("sayGuided speaks the guided version only with guidance received since the prior step", async () => {
      const scheduler = manualScheduler();
      const engine = createSimulatedEngine({ schedule: scheduler.schedule });
      setSimulatedScript([
        { expectUserAudio: 20, text: "achei caro demais" },
        { sayGuided: { guided: "Orientado", unguided: "Livre" } },
        { expectUserAudio: 20, text: "e o prazo?" },
        { sayGuided: { guided: "Orientado 2", unguided: "Livre 2" } },
      ]);
      const session = await engine.connect(config, "");
      const log = record(session);
      // The caller of the engine supplies guidance upon receiving caller speech, as the real call does.
      session.on("transcript", (turn) => {
        if (turn.text === "achei caro demais") session.guide?.("Reforce o que está incluso.");
      });
      scheduler.flush();
      session.sendAudio(audio(20));
      scheduler.flush();
      session.sendAudio(audio(20));
      scheduler.flush();
      expect(log.filter((line) => !line.startsWith("audio"))).toEqual([
        "user: achei caro demais",
        "agent: Orientado",
        "user: e o prazo?",
        // Guidance has been consumed. Without new guidance, the next step speaks the free version.
        "agent: Livre 2",
      ]);
      expect((session as SimulatedSession).guidance).toEqual(["Reforce o que está incluso."]);
    });

    it("ignores guidance received before the previous step", async () => {
      const scheduler = manualScheduler();
      const engine = createSimulatedEngine({ schedule: scheduler.schedule });
      setSimulatedScript([{ expectUserAudio: 20 }, { say: "Um momento" }, { sayGuided: { guided: "Orientado", unguided: "Livre" } }]);
      const session = await engine.connect(config, "");
      const log = record(session);
      scheduler.flush();
      session.guide?.("velha");
      session.sendAudio(audio(20));
      scheduler.flush();
      expect(log.filter((line) => line.startsWith("agent"))).toEqual(["agent: Um momento", "agent: Livre"]);
    });

    it("guide does not call say or emit audio or transcripts, and does nothing after close", async () => {
      const scheduler = manualScheduler();
      const engine = createSimulatedEngine({ schedule: scheduler.schedule });
      setSimulatedScript([{ expectUserAudio: 1000 }]);
      const session = await engine.connect(config, "");
      const log = record(session);
      const say = vi.spyOn(session, "say");
      scheduler.flush();
      session.guide?.("Não ofereça desconto.");
      scheduler.flush();
      expect(say).not.toHaveBeenCalled();
      expect(log).toEqual([]);
      await session.close();
      session.guide?.("depois do fim");
      expect((session as SimulatedSession).guidance).toEqual(["Não ofereça desconto."]);
    });

    it("rejects sayGuided without both versions", () => {
      expect(() => setSimulatedScript([{ sayGuided: { guided: "só uma" } } as never])).toThrow();
    });
  });
});
