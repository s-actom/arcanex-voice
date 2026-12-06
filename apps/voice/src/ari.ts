/**
 * Minimal client for Asterisk REST Interface (ARI), limited to what the voice process uses.
 * Protocol and prior lessons come from the DeskcommCRM voice module (lib/voip/ariClient.ts, MIT,
 * same author, see CREDITS.md). ARI controls the channel. The dialplan carries audio over
 * AudioSocket because bridge + externalMedia failed to return injected audio to the trunk. The
 * outbound caller chooses the channel ID up front so the call can be recorded when the channel is
 * created. Destinations use `PJSIP/<number>@<endpoint>`. The E.164 `+` depends on the line. See
 * `dialString`.
 */
import WebSocket from "ws";
import { z } from "zod";
import { messageOf, silentLogger, type Logger } from "./log";
import { realSchedule, type Schedule } from "./transport";

const eventSchema = z.object({
  type: z.string(),
  args: z.array(z.string()).optional(),
  channel: z
    .object({
      id: z.string(),
      name: z.string().optional(),
      caller: z.object({ number: z.string().optional() }).optional(),
      dialplan: z.object({ exten: z.string().optional() }).optional(),
    })
    .optional(),
  cause_txt: z.string().optional(),
  // The ARI `Dial` event reports the dialing channel in `caller`. The usual `channel` field does
  // not carry it.
  caller: z.object({ id: z.string() }).optional(),
  dialstatus: z.string().optional(),
});
export type AriEvent = z.infer<typeof eventSchema>;
export type AriChannel = NonNullable<AriEvent["channel"]>;

const endpointsSchema = z.array(z.object({ resource: z.string(), state: z.string().optional() }));
export type AriEndpoint = z.infer<typeof endpointsSchema>[number];
const variableSchema = z.object({ value: z.string().optional() });

export interface OriginateParams {
  /** Ex.: `PJSIP/5531999998888@trunk-<id>`. */
  endpoint: string;
  context: string;
  extension: string;
  channelId: string;
  callerId?: string;
  variables: Record<string, string>;
  timeoutSeconds?: number;
}

export interface AriClient {
  /** `busy` gives the caller a busy signal before disconnecting. */
  hangup(channelId: string, reason?: "busy"): Promise<void>;
  setVariable(channelId: string, name: string, value: string): Promise<void>;
  /**
   * Reads a channel variable or function such as `CHANNEL(pjsip,remote_addr)`. An empty result is
   * `""`.
   */
  getVariable(channelId: string, name: string): Promise<string>;
  /** Returns a Stasis channel to the dialplan. */
  continueDialplan(channelId: string, context: string, extension: string, priority?: number): Promise<void>;
  originate(params: OriginateParams): Promise<void>;
  reloadModule(name: string): Promise<void>;
  listEndpoints(technology: string): Promise<AriEndpoint[]>;
  /** Event stream state reported by the Asterisk health check. */
  status(): { connected: boolean; detail: string };
  onEvent(handler: (event: AriEvent) => void): void;
  /** Fires on each event stream connection, including reconnections. */
  onConnected(handler: () => void): void;
  /** Opens and maintains the event stream, retrying on disconnect or Asterisk downtime. */
  start(): void;
  close(): void;
}

export interface AriClientOptions {
  url: string;
  app: string;
  username: string;
  password: string;
  fetch?: typeof fetch;
  schedule?: Schedule;
  log?: Logger;
}

const REQUEST_TIMEOUT_MS = 5000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15_000;

export function createAriClient(options: AriClientOptions): AriClient {
  const doFetch = options.fetch ?? fetch;
  const schedule = options.schedule ?? realSchedule;
  const log = options.log ?? silentLogger;
  const base = options.url.replace(/\/+$/, "");
  const authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`;

  const eventHandlers: Array<(event: AriEvent) => void> = [];
  const connectedHandlers: Array<() => void> = [];
  let socket: WebSocket | undefined;
  let connected = false;
  let detail = "Not connected to the telephony server yet.";
  let closed = false;
  let retryMs = RECONNECT_MIN_MS;
  let cancelRetry: (() => void) | undefined;

  async function request(method: string, path: string, search: Record<string, string> = {}, body?: object): Promise<unknown> {
    const query = new URLSearchParams(search).toString();
    const response = await doFetch(`${base}/ari${path}${query ? `?${query}` : ""}`, {
      method,
      headers: { authorization, ...(body && { "content-type": "application/json" }) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw new AriError(response.status, `ARI ${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
    return text === "" ? null : JSON.parse(text);
  }

  function connect(): void {
    if (closed) return;
    const url = new URL(`${base.replace(/^http/, "ws")}/ari/events`);
    url.search = new URLSearchParams({ app: options.app, api_key: `${options.username}:${options.password}`, subscribeAll: "true" }).toString();
    const ws = new WebSocket(url);
    socket = ws;
    let lastError: string | undefined;

    ws.on("open", () => {
      connected = true;
      detail = "Connected.";
      retryMs = RECONNECT_MIN_MS;
      log("info", "ari events connected");
      for (const handler of connectedHandlers) handler();
    });
    ws.on("message", (data) => {
      let raw: unknown;
      try {
        raw = JSON.parse(data.toString());
      } catch (error) {
        log("error", "ari sent an event that is not JSON", { error: messageOf(error) });
        return;
      }
      const parsed = eventSchema.safeParse(raw);
      if (!parsed.success) return;
      for (const handler of eventHandlers) handler(parsed.data);
    });
    ws.on("error", (error) => {
      lastError = error.message;
    });
    ws.on("unexpected-response", (_request, response) => {
      lastError = `HTTP ${response.statusCode}${response.statusCode === 401 ? " (ARI user or password refused)" : ""}`;
      ws.terminate();
    });
    ws.on("close", (code) => {
      if (socket === ws) socket = undefined;
      connected = false;
      if (closed) return;
      detail = `The telephony server (Asterisk) is not reachable at ${base}: ${lastError ?? `connection closed (code ${code})`}. Retrying.`;
      log("error", "ari events disconnected; will retry", { error: lastError, code, retryMs });
      cancelRetry = schedule(connect, retryMs);
      retryMs = Math.min(retryMs * 2, RECONNECT_MAX_MS);
    });
  }

  return {
    async hangup(channelId, reason) {
      try {
        await request("DELETE", `/channels/${encodeURIComponent(channelId)}`, reason ? { reason } : {});
      } catch (error) {
        // A nonexistent channel is already hung up.
        if (!(error instanceof AriError && error.status === 404)) throw error;
      }
    },
    async setVariable(channelId, name, value) {
      await request("POST", `/channels/${encodeURIComponent(channelId)}/variable`, { variable: name, value });
    },
    async getVariable(channelId, name) {
      const answer = variableSchema.parse(await request("GET", `/channels/${encodeURIComponent(channelId)}/variable`, { variable: name }));
      return answer.value ?? "";
    },
    async continueDialplan(channelId, context, extension, priority = 1) {
      await request("POST", `/channels/${encodeURIComponent(channelId)}/continue`, {}, { context, extension, priority });
    },
    async originate(params) {
      await request(
        "POST",
        "/channels",
        {},
        {
          endpoint: params.endpoint,
          context: params.context,
          extension: params.extension,
          priority: 1,
          channelId: params.channelId,
          callerId: params.callerId,
          timeout: params.timeoutSeconds ?? 45,
          variables: params.variables,
        },
      );
    },
    async reloadModule(name) {
      await request("PUT", `/asterisk/modules/${encodeURIComponent(name)}`);
    },
    async listEndpoints(technology) {
      return endpointsSchema.parse(await request("GET", `/endpoints/${encodeURIComponent(technology)}`));
    },
    status: () => ({ connected, detail }),
    onEvent: (handler) => void eventHandlers.push(handler),
    onConnected: (handler) => void connectedHandlers.push(handler),
    start: connect,
    close() {
      closed = true;
      cancelRetry?.();
      socket?.terminate();
    },
  };
}

export class AriError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Outbound destination format is `PJSIP/<number>@<endpoint>`. Omit the `+` by default for providers
 * that accept only digits. An `outbound_host` line such as Twilio Elastic SIP Trunking uses full
 * E.164 via `keepPlus`. Twilio rejects a missing `+` with 32101 (#675). On 01/12/2026 the pinned
 * Compose Asterisk version 20.20.1 accepted `+` in the Request-URI for both IP and hostname
 * destinations (`INVITE sip:+14155550123@<destino>`).
 */
export const dialString = (toE164: string, trunkId: string, options: { keepPlus?: boolean } = {}): string =>
  `PJSIP/${options.keepPlus === true ? toE164 : toE164.replace(/^\+/, "")}@${trunkEndpointName(trunkId)}`;

/** PJSIP endpoint name for a trunk, written by `trunks.ts` and read by `inbound.ts`. */
export const trunkEndpointName = (trunkId: string): string => `trunk-${trunkId}`;
