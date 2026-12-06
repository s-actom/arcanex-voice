import WebSocket from "ws";
import type { SessionEmitter } from "./emitter";
import { EngineTimeoutError, type ConnectOptions } from "./types";

export const READY_TIMEOUT_MS = 10_000;

const timer = (options: Pick<ConnectOptions, "schedule">, fn: () => void, delayMs: number): (() => void) => {
  if (options.schedule) return options.schedule(fn, delayMs);
  const handle = setTimeout(fn, delayMs);
  return () => clearTimeout(handle);
};

export interface ProviderSocket {
  send(message: object): void;
  close(): Promise<void>;
}

interface ProviderSocketOptions {
  url: string;
  headers?: Record<string, string>;
  /** Provider name used in error messages. */
  label: string;
  emitter: SessionEmitter;
  /** Receives JSON-decoded messages. The caller validates their shape. */
  onMessage(message: unknown): void;
  /**
   * Close the client did not request, with details from the provider such as error, status code,
   * and reason.
   */
  onClosed?(detail: string): void;
  /** Connection startup timeout and its scheduler. */
  timeout?: Pick<ConnectOptions, "readyTimeoutMs" | "schedule">;
}

/**
 * Opens the provider WebSocket and enforces the session close contract. An unsolicited close emits
 * `error` and `closed`. `close()` is idempotent and emits `closed("client")`.
 */
export function openProviderSocket(options: ProviderSocketOptions): Promise<ProviderSocket> {
  const { label, emitter } = options;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(options.url, { headers: options.headers });
    let opened = false;
    let timedOut = false;
    let closedByClient = false;
    // Without a timeout, a provider that accepts TCP without completing the handshake could leave
    // the caller in silence indefinitely.
    const timeoutMs = options.timeout?.readyTimeoutMs ?? READY_TIMEOUT_MS;
    const cancelTimeout = timer(options.timeout ?? {}, () => {
      if (opened) return;
      timedOut = true;
      ws.terminate();
      reject(new EngineTimeoutError(`${label}: the provider did not respond within ${timeoutMs / 1000} s when opening the connection`));
    }, timeoutMs);
    let lastError: Error | undefined;
    let markClosed: () => void = () => undefined;
    const closed = new Promise<void>((done) => (markClosed = done));

    const socket: ProviderSocket = {
      send(message) {
        // The bridge may still send audio after closing. Ignore it because there is no receiver.
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
      },
      close() {
        if (!closedByClient) {
          closedByClient = true;
          ws.close();
        }
        return closed;
      },
    };

    ws.on("open", () => {
      cancelTimeout();
      opened = true;
      resolve(socket);
    });
    ws.on("error", (error) => {
      lastError = error;
    });
    ws.on("message", (data) => {
      let message: unknown;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return; // Ignore non-JSON frames because neither protocol uses them.
      }
      options.onMessage(message);
    });
    ws.on("close", (code, reason) => {
      markClosed();
      cancelTimeout();
      if (timedOut) return;
      const detail = [lastError?.message, `code ${code}`, reason.toString()].filter(Boolean).join("; ");
      if (!opened) {
        reject(new Error(`${label}: could not connect (${detail})`));
        return;
      }
      options.onClosed?.(detail);
      if (closedByClient) {
        emitter.emit("closed", "client");
        return;
      }
      emitter.emit("error", new Error(`${label}: the connection dropped (${detail})`));
      emitter.emit("closed", "socket_closed");
    });
  });
}

/**
 * Waits for provider session confirmation with a deadline. If the provider accepted the connection
 * but says nothing, close the session with `error` and `closed` and reject `connect` with
 * `EngineTimeoutError`.
 */
export async function awaitSessionReady(
  ready: Promise<void>,
  socket: ProviderSocket,
  options: { label: string; emitter: SessionEmitter; timeout: Pick<ConnectOptions, "readyTimeoutMs" | "schedule"> },
): Promise<void> {
  const timeoutMs = options.timeout.readyTimeoutMs ?? READY_TIMEOUT_MS;
  let cancel: () => void = () => undefined;
  const expired = new Promise<never>((_, reject) => {
    cancel = timer(options.timeout, () => reject(new EngineTimeoutError(`${options.label}: the provider did not confirm the session within ${timeoutMs / 1000} s`)), timeoutMs);
  });
  try {
    await Promise.race([ready, expired]);
  } catch (error) {
    if (error instanceof EngineTimeoutError) options.emitter.emit("error", error);
    await socket.close();
    throw error;
  } finally {
    cancel();
    // The session that lost the race can still reject after the socket closes. Its rejection is
    // already handled.
    ready.catch(() => undefined);
  }
}
