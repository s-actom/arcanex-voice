import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { VoiceSession, VoiceSessionEvents } from "../types";

type Message = Record<string, unknown>;
type Waiter = { matches: (message: Message) => boolean; resolve: (message: Message) => void };

/**
 * Fake WebSocket server on port 0. Records engine messages and sends test responses.
 * `rejectUpgrade` refuses the handshake with that HTTP status, as a provider can do for a bad key.
 */
export async function startFakeProvider(options: { rejectUpgrade?: number } = {}) {
  const server = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    ...(options.rejectUpgrade !== undefined ? { verifyClient: (_info: unknown, done: (ok: boolean, code?: number) => void) => done(false, options.rejectUpgrade) } : {}),
  });
  await once(server, "listening");
  const unread: Message[] = [];
  const waiters: Waiter[] = [];
  let client: WebSocket | undefined;
  const clients: WebSocket[] = [];
  const origin = new WeakMap<Message, number>();
  const request: { url: string; authorization: string; headers: Record<string, string | string[] | undefined> } = { url: "", authorization: "", headers: {} };

  server.on("connection", (socket, incoming) => {
    client = socket;
    clients.push(socket);
    request.url = incoming.url ?? "";
    request.authorization = incoming.headers.authorization ?? "";
    request.headers = incoming.headers;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as Message;
      origin.set(message, clients.indexOf(socket));
      const index = waiters.findIndex((waiter) => waiter.matches(message));
      if (index === -1) unread.push(message);
      else waiters.splice(index, 1)[0]?.resolve(message);
    });
  });

  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    request,
    /** Number of connections opened by the engine, including any resumption. */
    connections: (): number => clients.length,
    /** Whether the connection at zero-based `index` is still open. */
    isOpen: (index: number): boolean => clients[index]?.readyState === 1,
    /** Zero-based index of the connection that delivered the engine message. */
    connectionOf: (message: Message): number | undefined => origin.get(message),
    /** Next engine message matching the predicate, including unread messages already received. */
    waitFor(matches: (message: Message) => boolean): Promise<Message> {
      const index = unread.findIndex(matches);
      if (index !== -1) return Promise.resolve(unread.splice(index, 1)[0] as Message);
      return new Promise((resolve) => waiters.push({ matches, resolve }));
    },
    /** Whether an unread engine message matches the predicate, without consuming it. */
    hasUnread: (matches: (message: Message) => boolean): boolean => unread.some(matches),
    /** Sends on the newest connection. */
    send(message: unknown): void {
      client?.send(typeof message === "string" ? message : JSON.stringify(message));
    },
    /** Sends on the connection at zero-based `index`, even if a newer one opened. */
    sendOn(index: number, message: unknown): void {
      clients[index]?.send(typeof message === "string" ? message : JSON.stringify(message));
    },
    /** Drops the newest connection or connection `index` without warning, as in a network failure. */
    drop(index?: number): void {
      (index === undefined ? client : clients[index])?.terminate();
    },
    /** Closes the connection with a code and reason, as when a provider refuses a session. */
    refuse(code: number, reason: string): void {
      client?.close(code, reason);
    },
    async stop(): Promise<void> {
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function nextEvent<K extends keyof VoiceSessionEvents>(
  session: VoiceSession,
  event: K,
): Promise<Parameters<VoiceSessionEvents[K]>> {
  return new Promise((resolve) => {
    let seen = false;
    const handler = (...args: unknown[]): void => {
      if (seen) return;
      seen = true;
      resolve(args as Parameters<VoiceSessionEvents[K]>);
    };
    session.on(event, handler as VoiceSessionEvents[K]);
  });
}
