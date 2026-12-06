import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeReply {
  status: number;
  /** Serialize objects as JSON and send strings unchanged. */
  body?: unknown;
  /** Never responds, so only the caller timeout can end the request. */
  hang?: boolean;
}

/** Fake HTTP server on port 0. Records requests and sends the response configured by the test. */
export async function startFakeHttp() {
  let reply: FakeReply = { status: 200, body: {} };
  const requests: Array<{ method: string; url: string; headers: IncomingHttpHeaders }> = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers });
    if (reply.hang) return;
    const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    response.writeHead(reply.status, { "content-type": "application/json" }).end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    respond(next: FakeReply): void {
      reply = next;
    },
    async stop(): Promise<void> {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Scheduler that expires the deadline immediately so timeout tests do not wait on a clock. */
export const expireAtOnce = (fn: () => void): (() => void) => {
  queueMicrotask(fn);
  return () => undefined;
};
