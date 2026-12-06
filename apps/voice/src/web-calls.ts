import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { recordEvent, SPEND_CAP_REACHED, spendCapReached, withOrg, type Clock, type Db } from "@deskvoice/core";
import { WebSocketServer, type WebSocket } from "ws";
import { engineKeySetting, startCallSession, type CallSession, type CallSessionDeps } from "./call-session";
import { messageOf, type Logger } from "./log";
import { realSchedule, type Schedule } from "./transport";
import { createWebTransport } from "./web-transport";

export const WEB_TOKEN_TTL_SECONDS = 60;
/**
 * How long to recognize an expired invitation. A late connection within that window can receive an
 * expiry message even after a suspended tab or slow network. Later it is treated as an invalid
 * token.
 */
export const EXPIRED_INVITE_MEMORY_MS = 30 * 60 * 1000;
const MAX_MESSAGE_BYTES = 64 * 1024;
// Above this threshold, `ws` closes the connection before buffering the whole message.
const HARD_MESSAGE_BYTES = 1024 * 1024;
// Mono PCM16 at 8 kHz yields 16 000 bytes per second. Browser audio arrives in realtime. Allow for
// network bursts and clock differences, but reject rates far above microphone input.
const AUDIO_BYTES_PER_SECOND = 16_000;
const FLOOD_FACTOR = 2;
const FLOOD_BURST_SECONDS = 5;
const CLOSE_BAD_REQUEST = 4400;
const CLOSE_UNAUTHORIZED = 4401;
const PATHS = new Set(["/voice-ws", "/"]);

export type WebCallRefusalCode = "agent_not_found" | "agent_disabled" | "engine_not_configured" | "engine_not_installed" | "engine_simulated" | "too_many_web_calls" | "spend_cap_reached";
/**
 * Per-organization browser call concurrency including reservations awaiting connection. Each call
 * already has duration and cost caps. The concurrency limit also bounds aggregate exposure from a
 * client opening a loop of calls.
 */
export const MAX_WEB_CALLS_PER_ORGANIZATION = 3;
export type WebCallRequest = { callId: string; token: string; expiresInSeconds: number } | { code: WebCallRefusalCode; message: string };

export interface WebCallsDeps {
  db: Db;
  clock: Clock;
  session: CallSessionDeps;
  port: number;
  host?: string;
  schedule?: Schedule;
  /** Monotonic millisecond clock for speech pacing and input rate limits. */
  now?: () => number;
  log: Logger;
  /** Track started conversations so the process can finalize them on shutdown. */
  onSession(session: CallSession): void;
}

export interface WebCalls {
  port: number;
  request(input: { organizationId: string; agentId: string; userId: string }): Promise<WebCallRequest>;
  health(): { status: "ok" | "fail"; detail: string };
  close(): Promise<void>;
}

interface Pending {
  digest: Buffer;
  expiresAt: number;
  callId: string;
  organizationId: string;
  agentId: string;
  userId: string;
  cancelExpiry: () => void;
  slot: Slot;
}

/** One reservation toward the organization's concurrency cap. Release it once. */
interface Slot {
  organizationId: string;
  released: boolean;
}

/** Expired invite entry retains only the digest without the token or call. */
interface Remembered {
  digest: Buffer;
  forget: () => void;
}

/**
 * A matching token. `entry` is an active invitation. `expired` matches a closed call's expired
 * invitation.
 */
type Redeemed = { entry: Pending } | { expired: true };

const digestOf = (token: string): Buffer => createHash("sha256").update(token).digest();

/** Reject the upgrade with an ordinary HTTP response when no valid invitation exists. */
function refuseUpgrade(socket: Duplex, status: 401 | 404, reason: string): void {
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * Browser calls use the dashboard microphone and share the same conversation, tools, notice, caps,
 * and summary as other calls. Only transport differs. The WebSocket endpoint accepts any `Origin`
 * and authenticates by token. The internal API issues a token to an authenticated dashboard session
 * for an existing call. It lives in this process only, lasts 60 s, and can be used once. Check it
 * before upgrade. An invalid invitation receives ordinary HTTP 401 or 404 without a WebSocket
 * connection.
 */
export async function startWebCalls(deps: WebCallsDeps): Promise<WebCalls> {
  const { db, clock, log } = deps;
  const schedule = deps.schedule ?? realSchedule;
  const now = deps.now ?? (() => performance.now());
  const pending = new Set<Pending>();
  const expired = new Set<Remembered>();
  // Occupied slots per organization includes pending connections and active calls.
  const occupied = new Map<string, number>();
  const reserve = (organizationId: string): Slot | null => {
    const used = occupied.get(organizationId) ?? 0;
    if (used >= MAX_WEB_CALLS_PER_ORGANIZATION) return null;
    occupied.set(organizationId, used + 1);
    return { organizationId, released: false };
  };
  const release = (slot: Slot): void => {
    if (slot.released) return;
    slot.released = true;
    const left = (occupied.get(slot.organizationId) ?? 1) - 1;
    if (left > 0) occupied.set(slot.organizationId, left);
    else occupied.delete(slot.organizationId);
  };

  /** Consume the token and return its call. Remove the token so it cannot be reused. */
  function redeem(token: string | null): Redeemed | null {
    if (!token) return null;
    const given = digestOf(token);
    let found: Pending | null = null;
    let stale: Remembered | null = null;
    // Compare against all candidates in constant time so response timing does not disclose
    // closeness.
    for (const entry of pending) if (timingSafeEqual(entry.digest, given)) found = entry;
    for (const entry of expired) if (timingSafeEqual(entry.digest, given)) stale = entry;
    if (stale) {
      // An expired token still in memory can report expiry once before it is forgotten.
      expired.delete(stale);
      stale.forget();
      return { expired: true };
    }
    if (!found) return null;
    pending.delete(found);
    found.cancelExpiry();
    if (clock.now().getTime() < found.expiresAt) return { entry: found };
    // If the deadline passed before the timer fired, close the call now.
    closeNeverConnected(found);
    return { expired: true };
  }

  /** A dashboard call that never connects must not stay ringing indefinitely. */
  async function neverConnected(entry: Pending): Promise<void> {
    release(entry.slot);
    await withOrg(db, entry.organizationId, async (q) => {
      const closed = await q.exec("update calls set status = 'failed', end_reason = 'web_never_connected', ended_at = $2 where id = $1 and status = 'ringing'", [entry.callId, clock.now()]);
      if (closed === 1) await recordEvent(q, entry.callId, "call_ended", { status: "failed", reason: "web_never_connected", channel: "web" }, clock.now());
    });
  }

  const closeNeverConnected = (entry: Pending): void =>
    void neverConnected(entry).catch((error: unknown) => log("error", "could not close a web call that never connected", { callId: entry.callId, error: messageOf(error) }));

  const expire = (entry: Pending): void => {
    if (!pending.delete(entry)) return;
    closeNeverConnected(entry);
  };

  /** When the invitation expires, close its call and retain the digest temporarily. */
  const timedOut = (entry: Pending): void => {
    if (!pending.has(entry)) return;
    expire(entry);
    const remembered: Remembered = { digest: entry.digest, forget: () => undefined };
    remembered.forget = schedule(() => expired.delete(remembered), EXPIRED_INVITE_MEMORY_MS);
    expired.add(remembered);
  };

  const server = new WebSocketServer({ noServer: true, maxPayload: HARD_MESSAGE_BYTES });
  // This HTTP endpoint handles WebSocket upgrades only.
  const http = createServer((_request, response) => {
    response.writeHead(426, { Connection: "close", "Content-Length": "0" });
    response.end();
  });
  http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", (error) => log("error", "web call socket error", { error: error.message }));
    const url = new URL(request.url ?? "/", "http://voice");
    // Skip token lookup if the request path is not a call path.
    if (!PATHS.has(url.pathname)) return refuseUpgrade(socket, 404, "Not Found");
    // Missing, incorrect, or reused tokens do not open a WebSocket.
    const redeemed = redeem(url.searchParams.get("token"));
    if (!redeemed) return refuseUpgrade(socket, 401, "Unauthorized");
    // For a remembered expired token, open then close with 4401 so the dashboard can report expiry.
    // The call and reservation have already been released.
    if ("expired" in redeemed) return server.handleUpgrade(request, socket, head, (ws) => ws.close(CLOSE_UNAUTHORIZED));
    const { entry } = redeemed;
    // The token has been consumed. If the handshake fails because of an invalid header or dropped
    // socket, close the call and release the slot instead of leaving it ringing.
    let connected = false;
    socket.once("close", () => {
      if (!connected) closeNeverConnected(entry);
    });
    server.handleUpgrade(request, socket, head, (ws) => {
      connected = true;
      onConnection(ws, entry);
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("listening", resolve);
    http.once("error", reject);
    http.listen(deps.port, deps.host);
  });
  http.on("error", (error) => log("error", "web call server error", { error: error.message }));

  function onConnection(socket: WebSocket, entry: Pending): void {
    socket.on("error", (error) => log("error", "web call socket error", { error: error.message }));

    const transport = createWebTransport(socket, { schedule, now });
    const openedAt = now();
    let received = 0;
    const reject = (why: string): void => {
      log("error", "web call closed for breaking the protocol", { callId: entry.callId, why });
      socket.close(CLOSE_BAD_REQUEST);
      transport.callerLeft();
    };

    socket.on("message", (data: Buffer, isBinary: boolean) => {
      if (data.length > MAX_MESSAGE_BYTES) return reject("message over 64 KB");
      if (isBinary) {
        received += data.length;
        const allowed = ((now() - openedAt) / 1000 + FLOOD_BURST_SECONDS) * AUDIO_BYTES_PER_SECOND * FLOOD_FACTOR;
        if (received > allowed) return reject("audio far above real time");
        // Drop a trailing partial sample because a PCM16 sample is two bytes.
        if (data.length >= 2) transport.receiveAudio(data.subarray(0, data.length - (data.length % 2)));
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch (error) {
        return reject(`text that is not JSON (${messageOf(error)})`);
      }
      if (typeof message === "object" && message !== null && "type" in message && message.type === "hangup") transport.callerLeft();
      // Ignore unrecognized message types so newer dashboards can add them while older servers
      // still work.
    });
    // If the browser closes without `hangup`, for example after tab close or network loss, treat it
    // as caller hang-up.
    socket.on("close", () => transport.callerLeft());

    const session = startCallSession(deps.session, {
      organizationId: entry.organizationId,
      callId: entry.callId,
      agentId: entry.agentId,
      transport,
      started: { channel: "web", userId: entry.userId },
    });
    deps.onSession(session);
    void session.done.then((outcome) => transport.end(outcome.status, outcome.endReason)).finally(() => release(entry.slot));
    socket.send(JSON.stringify({ type: "ready", callId: entry.callId }));
  }

  return {
    port: (http.address() as AddressInfo).port,

    async request(input) {
      const { engines } = deps.session;
      // Reserve the slot before awaiting so simultaneous calls cannot both pass the cap.
      const slot = reserve(input.organizationId);
      if (!slot) {
        return { code: "too_many_web_calls", message: `This organization already has ${MAX_WEB_CALLS_PER_ORGANIZATION} browser calls at the same time. End one of them, or wait a minute, and call again.` };
      }
      const prepared = await withOrg(db, input.organizationId, async (q): Promise<{ callId: string } | { code: WebCallRefusalCode; message: string }> => {
        // Check monthly spend (slice 7c) before agent selection. Without a cap, skip summing. The
        // cap refusal alone creates a `refused` call with `call_refused`, consistent with carrier
        // and WhatsApp calls. It reflects organization state an admin needs to see. Other refusals
        // concern the requesting user and stay in the dashboard. The refused row has no phone and
        // is already ended, so it occupies no inbound slot. Release the browser slot reserved
        // before the database call. The dashboard response remains without `callId`.
        const cap = await spendCapReached(q, clock.now());
        if (cap.reached) {
          const now = clock.now();
          // Load the agent only for the foreign key. Use null when it belongs to another
          // organization or was deleted.
          const known = await q.one<{ id: string }>("select id from agents where id = $1", [input.agentId]);
          const refused = await q.one<{ id: string }>(
            `insert into calls (organization_id, agent_id, direction, channel, status, end_reason, started_at, ended_at)
             values ($1, $2, 'inbound', 'web', 'refused', $3, $4, $4) returning id`,
            [input.organizationId, known?.id ?? null, SPEND_CAP_REACHED, now],
          );
          if (!refused) throw new Error("Refused web call was not created");
          await recordEvent(q, refused.id, "call_refused", { reason: SPEND_CAP_REACHED, channel: "web", userId: input.userId, capCents: cap.capCents }, now);
          return { code: SPEND_CAP_REACHED, message: "This organization reached its monthly spending cap. The installation administration can change the cap." };
        }
        const agent = await q.one<{ enabled: boolean; engine: string; pipeline: unknown }>("select enabled, engine, pipeline from agents where id = $1", [input.agentId]);
        if (!agent) return { code: "agent_not_found", message: "This agent does not exist in this organization." };
        if (!agent.enabled) return { code: "agent_disabled", message: "This agent is turned off." };
        // With `agents.pipeline` set (pipeline design, slice 5b-2), use pipeline and skip the
        // agent's `engine`, just like a phone call. `startCallSession` owns opening, spending cap,
        // per-component ledger, and refusal if key, price, or confirmation under 9.1 is missing.
        // Keeping the validation there prevents a browser-specific bypass or divergence.
        // `usesPipeline` follows the same condition, using `engine` for null.
        const pipeline = agent.pipeline !== null && agent.pipeline !== undefined;
        if (!pipeline) {
          // Refuse before opening someone's microphone for a call that cannot start.
          if (agent.engine === "simulated") {
            return { code: "engine_simulated", message: "This agent uses the simulated engine, which follows a script and does not talk. Change the agent's voice engine to a real one to call it from the browser." };
          }
          const engine = engines.get(agent.engine);
          if (!engine) return { code: "engine_not_installed", message: `The voice engine "${agent.engine}" of this agent is not available in this installation. Choose another voice engine on the agent's screen.` };
          if (!engine.keyless) {
            const key = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [input.organizationId, engineKeySetting(agent.engine)]);
            if (typeof key?.value !== "string") return { code: "engine_not_configured", message: `No API key is saved for the voice engine ${engine.label}. Save it in the settings before calling.` };
          }
        }
        const call = await q.one<{ id: string }>(
          "insert into calls (organization_id, agent_id, direction, channel, status, engine, started_at) values ($1, $2, 'inbound', 'web', 'ringing', $3, $4) returning id",
          [input.organizationId, input.agentId, pipeline ? "pipeline" : agent.engine, clock.now()],
        );
        if (!call) throw new Error("Web call was not created");
        return { callId: call.id };
      }).catch((error: unknown) => {
        // If the database fails before call creation, release the reserved slot.
        release(slot);
        throw error;
      });
      if (!("callId" in prepared)) {
        release(slot);
        return prepared;
      }

      const token = randomBytes(32).toString("base64url");
      const entry: Pending = {
        digest: digestOf(token),
        expiresAt: clock.now().getTime() + WEB_TOKEN_TTL_SECONDS * 1000,
        callId: prepared.callId,
        organizationId: input.organizationId,
        agentId: input.agentId,
        userId: input.userId,
        cancelExpiry: () => undefined,
        slot,
      };
      entry.cancelExpiry = schedule(() => timedOut(entry), WEB_TOKEN_TTL_SECONDS * 1000);
      pending.add(entry);
      return { callId: prepared.callId, token, expiresInSeconds: WEB_TOKEN_TTL_SECONDS };
    },

    health: () => ({ status: "ok", detail: `Listening for browser calls on port ${(http.address() as AddressInfo | null)?.port ?? deps.port}.` }),

    async close() {
      for (const entry of pending) entry.cancelExpiry();
      for (const entry of [...pending]) expire(entry);
      for (const remembered of expired) remembered.forget();
      expired.clear();
      // The caller already ended active conversations. Drop anything still open.
      for (const client of server.clients) client.terminate();
      server.close();
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}
