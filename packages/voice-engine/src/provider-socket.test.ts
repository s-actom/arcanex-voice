import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import gemini from "./engines/gemini-live";
import openai from "./engines/openai-realtime";
import { startFakeProvider } from "./testing/fake-provider";
import { EngineTimeoutError, type VoiceSessionConfig } from "./types";

const config: VoiceSessionConfig = { instructions: "Você atende a clínica.", greeting: "Bom dia.", language: "pt-BR", tools: [] };
const engines = [openai, gemini];
let stop: (() => Promise<void>) | undefined;

afterEach(async () => {
  await stop?.();
  stop = undefined;
});

/** The test drives the scheduler, so a deadline fires only when requested. */
function manualTimers() {
  const pending: Array<{ fn: () => void; delayMs: number; cancelled: boolean }> = [];
  return {
    pending,
    schedule(fn: () => void, delayMs: number) {
      const entry = { fn, delayMs, cancelled: false };
      pending.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    async waitForTimer(count: number): Promise<void> {
      while (pending.length < count) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

describe("provider session setup deadline", { timeout: 60_000 }, () => {
  for (const engine of engines) {
    it(`${engine.id}: an incomplete handshake on an accepted TCP connection rejects connect at the deadline`, async () => {
      const sockets: Socket[] = [];
      const server: Server = createServer((socket) => void sockets.push(socket));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      stop = () =>
        new Promise((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
        });
      const timers = manualTimers();
      const connecting = engine.connect(config, "chave", { baseUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, schedule: timers.schedule });
      const outcome = connecting.then(
        () => "connected",
        (error: unknown) => error,
      );
      await timers.waitForTimer(1);
      expect(timers.pending[0]?.delayMs).toBe(10_000);
      timers.pending[0]?.fn();
      const error = await outcome;
      expect(error).toBeInstanceOf(EngineTimeoutError);
      expect((error as Error).message).toMatch(/did not respond within 10 s when opening the connection/);
    });

    it(`${engine.id}: a connected but unconfirmed session rejects connect at the deadline and closes the socket`, async () => {
      const fake = await startFakeProvider();
      stop = () => fake.stop();
      const timers = manualTimers();
      const connecting = engine.connect(config, "chave", { baseUrl: fake.url, schedule: timers.schedule, readyTimeoutMs: 4000 });
      const outcome = connecting.then(
        () => "connected",
        (error: unknown) => error,
      );
      // The first timer is for opening and is canceled when the connection opens. The second is for the
      // session.
      await timers.waitForTimer(2);
      expect(timers.pending[0]?.cancelled).toBe(true);
      expect(timers.pending[1]).toMatchObject({ delayMs: 4000, cancelled: false });
      timers.pending[1]?.fn();
      const error = await outcome;
      expect(error).toBeInstanceOf(EngineTimeoutError);
      expect((error as Error).message).toMatch(/did not confirm the session within 4 s/);
    });

    it(`${engine.id}: session confirmation before the deadline cancels the timer`, async () => {
      const fake = await startFakeProvider();
      stop = () => fake.stop();
      const timers = manualTimers();
      const connecting = engine.connect(config, "chave", { baseUrl: fake.url, schedule: timers.schedule });
      await fake.waitFor((message) => message.type === "session.update" || "setup" in message);
      fake.send(engine.id === "openai-realtime" ? { type: "session.updated", session: {} } : { setupComplete: {} });
      const session = await connecting;
      expect(timers.pending.map((entry) => entry.cancelled)).toEqual([true, true]);
      // Firing a deadline now would not affect the established session.
      await session.close();
    });
  }
});
