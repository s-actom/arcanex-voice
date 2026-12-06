import { z } from "zod";
import { phoneOfWhatsAppId } from "@deskvoice/core";
import { realSchedule, type Schedule } from "./transport";
import { messageOf, silentLogger, type Logger } from "./log";

/**
 * Client for the local WaCalls service, which links a device and delivers WhatsApp calls
 * (github.com/JotaDev66/WaCalls, MIT). Only the voice process connects. The dashboard delegates to
 * it so the token stays in one process. Like WAHA, WaCalls uses a fixed Compose-internal address. A
 * configurable address could send the token elsewhere. `baseUrl` is a stub override for tests.
 * ALWAYS send the token in `Authorization`. WaCalls also accepts `?access_token=`, which this
 * client avoids because URLs are logged by proxies and servers. Contract read from `develop` at
 * pinned image commit `d16a076` on 12/11/2026, supplemented by DeskcommCRM on the same image. See
 * `docs/specs/2026-11-12-ligacao-pelo-whatsapp.md`, sections 2 and 8. This initial review did not
 * use a running WaCalls instance.
 */
export const WACALLS_URL = "http://wacalls:8080";
const TIMEOUT_MS = 10_000;

export type WacallsErrorCode =
  /** This process did not receive a token, such as in development or after an old installer upgrade. */
  | "not_configured"
  /** O WaCalls recusou o token. */
  | "unauthorized"
  | "unreachable"
  | "timeout"
  /** HTTP error status without a dedicated translation above. */
  | "rejected"
  /** Response does not match the WaCalls contract. */
  | "invalid_response";

export class WacallsError extends Error {
  override name = "WacallsError";
  constructor(
    readonly code: WacallsErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface WacallsOptions {
  /** `WACALLS_API_TOKEN` comes from the installer. An empty value disables WhatsApp calling here. */
  token: string;
  /** Test-only override. Production uses `WACALLS_URL`. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export const wacallsFromEnv = (): WacallsOptions => ({ token: process.env.WACALLS_API_TOKEN ?? "" });

/**
 * WaCalls session name contains the FULL organization ID. The first QR Code can arrive over SSE
 * before creation returns an ID, so identify it by name. DeskcommCRM observed two organizations
 * with a shared ID prefix seeing the same code when the short ID was used.
 */
export const wacallsSessionName = (organizationId: string): string => `deskvoice_${organizationId}`;

/**
 * Inverse of `wacallsSessionName`. Returns the owner organization or `null` if the name does not
 * match ours.
 */
export function organizationOfSession(name: string | null | undefined): string | null {
  return /^deskvoice_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(name ?? "")?.[1]?.toLowerCase() ?? null;
}

const sessionSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  jid: z.string().nullish(),
  state: z.string().nullish(),
  paired: z.boolean().nullish(),
});
export type WacallsSession = z.output<typeof sessionSchema>;
const sessionListSchema = z.object({ sessions: z.array(sessionSchema) });
const createdSchema = z.object({ id: z.string().min(1) });
const anything = z.unknown();

/**
 * Extracts a phone number from the JID and restores the ninth digit. A hidden `@lid` is not a phone
 * number.
 */
export const phoneOfJid = phoneOfWhatsAppId;

/**
 * A connected session is paired. DeskcommCRM observed `paired` can lag behind JID arrival. After
 * `logged_out`, a remaining JID no longer counts.
 */
export const isPaired = (session: WacallsSession): boolean => session.paired === true || (Boolean(session.jid) && session.state !== "logged_out");

interface Call {
  method?: string;
  body?: unknown;
  /** `X-Client-Id` identifies the owner of the call in WaCalls. */
  clientId?: string;
  /** HTTP status codes treated as already in the requested state for this operation. */
  tolerate?: number[];
}

function authorized(options: WacallsOptions): Record<string, string> {
  if (!options.token) throw new WacallsError("not_configured", "This voice process has no WaCalls token (WACALLS_API_TOKEN): WhatsApp calls are not available");
  return { Authorization: `Bearer ${options.token}` };
}

async function call<T>(options: WacallsOptions, path: string, schema: z.ZodType<T>, { method = "GET", body, clientId, tolerate = [] }: Call = {}): Promise<T | null> {
  const headers = { ...authorized(options), ...(clientId && { "X-Client-Id": clientId }) };
  let response: Response;
  let text: string;
  try {
    response = await (options.fetch ?? fetch)(`${options.baseUrl ?? WACALLS_URL}${path}`, {
      method,
      headers: { ...headers, Accept: "application/json", ...(body !== undefined && { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Do not forward the token on any redirect.
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw timedOut ? new WacallsError("timeout", `WaCalls did not answer ${method} ${path} in time`) : new WacallsError("unreachable", `Could not reach WaCalls (${method} ${path})`);
  }
  if (tolerate.includes(response.status)) return null;
  if (response.status === 401 || response.status === 403) throw new WacallsError("unauthorized", "WaCalls refused the installation token", response.status);
  if (!response.ok) throw new WacallsError("rejected", `WaCalls answered HTTP ${response.status} to ${method} ${path}: ${text.slice(0, 200)}`, response.status);
  let json: unknown = undefined;
  if (text !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      throw new WacallsError("invalid_response", `WaCalls answered ${method} ${path} with something that is not JSON`);
    }
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new WacallsError("invalid_response", `WaCalls answered ${method} ${path} outside the contract read in its code`);
  return parsed.data;
}

const sessionPath = (id: string): string => `/api/sessions/${encodeURIComponent(id)}`;

export async function wacallsListSessions(options: WacallsOptions): Promise<WacallsSession[]> {
  return (await call(options, "/api/sessions", sessionListSchema))?.sessions ?? [];
}

/**
 * Creates a session and starts pairing immediately. QR Code can arrive through SSE before this
 * response. Omit `POST /api/sessions/{id}/pair`: it replaced the WhatsApp client and stranded the
 * call subsystem on the old client in DeskcommCRM on 15/09/2026, where only container restart
 * recovered it. Re-pair by deleting and recreating.
 */
export async function wacallsCreateSession(options: WacallsOptions, name: string): Promise<string> {
  const created = await call(options, "/api/sessions", createdSchema, { method: "POST", body: { name } });
  if (!created) throw new WacallsError("invalid_response", "WaCalls answered the session creation with nothing");
  return created.id;
}

/** Desvincula o aparelho: ele some de "Aparelhos conectados" no celular. */
export async function wacallsLogoutSession(options: WacallsOptions, id: string): Promise<void> {
  await call(options, `${sessionPath(id)}/logout`, anything, { method: "POST" });
}

/**
 * Deletes the session. Treat a missing session as already gone because startup discards unpaired
 * sessions.
 */
export async function wacallsDeleteSession(options: WacallsOptions, id: string): Promise<void> {
  await call(options, sessionPath(id), anything, { method: "DELETE", tolerate: [404] });
}

const callPath = (sessionId: string, callId: string): string => `${sessionPath(sessionId)}/calls/${encodeURIComponent(callId)}`;
const answerSchema = z.object({ sdp_answer: z.string().min(1) });

/**
 * Sends this peer's SDP offer and returns the WaCalls answer with candidates. It waits for
 * gathering in `bridge.go`. A new offer for the same call replaces and closes the old leg.
 */
export async function wacallsAttachPeer(options: WacallsOptions, sessionId: string, callId: string, clientId: string, sdpOffer: string): Promise<string> {
  const answered = await call(options, `${callPath(sessionId, callId)}/webrtc`, answerSchema, { method: "POST", body: { sdp_offer: sdpOffer }, clientId });
  if (!answered) throw new WacallsError("invalid_response", "WaCalls answered the WebRTC offer with nothing");
  return answered.sdp_answer;
}

/**
 * Answers and assigns ownership to `clientId`. Each owner can hold only one active call (409), so
 * use one ID per call rather than per process.
 */
export async function wacallsAcceptCall(options: WacallsOptions, sessionId: string, callId: string, clientId: string): Promise<void> {
  await call(options, `${callPath(sessionId, callId)}/accept`, anything, { method: "POST", body: {}, clientId });
}

/** Hangs up. A missing session has no call to release. */
export async function wacallsEndCall(options: WacallsOptions, sessionId: string, callId: string): Promise<void> {
  await call(options, callPath(sessionId, callId), anything, { method: "DELETE", tolerate: [404] });
}

/**
 * SSE events of interest cover pairing state and call lifecycle, as specified by
 * `internal/app/events/broker.go:118-140` and `callregistry.go:62-66, 138-140`.
 */
const authStateSchema = z.object({
  type: z.literal("auth-state"),
  sessionId: z.string().min(1),
  state: z.string().nullish(),
  qr: z.string().min(1).nullish(),
  paired: z.boolean().nullish(),
});
export type WacallsAuthState = z.output<typeof authStateSchema>;
const eventSchema = z.discriminatedUnion("type", [
  authStateSchema,
  /** An inbound call started ringing. `peer` is the caller's JID (`@s.whatsapp.net` or `@lid`). */
  // `peerPhone` is the number from the offer (`caller_pn`) for an unresolved `@lid`. Only the image
  // with the fix (JotaDev66/WaCalls#69) includes it.
  z.object({ type: z.literal("incoming"), sessionId: z.string().min(1), id: z.string().min(1), peer: z.string(), peerPhone: z.string().optional() }),
  /** `starting`, `ringing`, `connected` (WhatsApp media ready), `reconnecting`, and `ended`. */
  z.object({ type: z.literal("call-status"), sessionId: z.string().min(1), id: z.string().min(1), status: z.string() }),
  z.object({ type: z.literal("call-ended"), id: z.string().min(1), reason: z.string().nullish() }),
  /**
   * Snapshot of active calls at SSE connect and on changes (`broker.go:207`,
   * `callregistry.go:200`). WaCalls does not send `initial`. `listenWacalls` sets it for the first
   * snapshot on each connection, which shows activity missed while disconnected.
   */
  z.object({
    type: z.literal("call-list"),
    initial: z.boolean().default(false),
    calls: z.array(
      z.object({
        sessionId: z.string().min(1),
        callId: z.string().min(1),
        owner: z.string().nullish(),
        direction: z.string().nullish(),
        peer: z.string().nullish(),
        peerPhone: z.string().nullish(),
        status: z.string(),
      }),
    ),
  }),
]);
export type WacallsEvent = z.output<typeof eventSchema>;

export interface WacallsEvents {
  /** Resolves once connected, both initially and after a drop. */
  ready(): Promise<void>;
  stop(): void;
}

const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 30_000;

/**
 * Keeps WaCalls SSE (`GET /api/events`) open using the token header. Reconnects with increasing
 * delay (1 s, 2 s, 4 s, up to 30 s). Ignore malformed and unrecognized events. Log when the stream
 * drops or returns, without logging every retry.
 */
export function listenWacalls(options: WacallsOptions, onEvent: (event: WacallsEvent) => void, deps: { schedule?: Schedule; log?: Logger } = {}): WacallsEvents {
  const schedule = deps.schedule ?? realSchedule;
  const log = deps.log ?? silentLogger;
  let stopped = false;
  let controller: AbortController | null = null;
  let cancelRetry: (() => void) | null = null;
  let delay = RETRY_FIRST_MS;
  let open = false;
  let lost = false;
  // Wait for the first `call-list` of this connection.
  let snapshot = false;
  let waiting: Array<() => void> = [];

  const opened = (): void => {
    open = true;
    delay = RETRY_FIRST_MS;
    if (lost) log("info", "wacalls events connected again");
    lost = false;
    for (const wake of waiting) wake();
    waiting = [];
  };

  const dispatch = (line: string): void => {
    // After stop, ignore any events from a connection still closing.
    if (stopped || !line.startsWith("data:")) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line.slice(5).trim());
    } catch {
      return;
    }
    const event = eventSchema.safeParse(raw);
    if (!event.success) return;
    if (event.data.type === "call-list" && snapshot) {
      snapshot = false;
      onEvent({ ...event.data, initial: true });
      return;
    }
    onEvent(event.data);
  };

  async function connect(): Promise<void> {
    controller = new AbortController();
    const response = await (options.fetch ?? fetch)(`${options.baseUrl ?? WACALLS_URL}/api/events`, {
      headers: { ...authorized(options), Accept: "text/event-stream", "X-Client-Id": "deskvoice-voice" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new WacallsError(response.status === 401 || response.status === 403 ? "unauthorized" : "rejected", `WaCalls answered HTTP ${response.status} to the events stream`, response.status);
    opened();
    snapshot = true;
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) dispatch(line);
    }
  }

  function run(): void {
    if (stopped) return;
    cancelRetry = null;
    connect().then(
      () => retry("the events stream ended"),
      (error: unknown) => retry(messageOf(error)),
    );
  }

  function retry(reason: string): void {
    open = false;
    if (stopped) return;
    if (!lost) log("error", "wacalls events lost; reconnecting", { reason });
    lost = true;
    cancelRetry = schedule(run, delay);
    delay = Math.min(delay * 2, RETRY_MAX_MS);
  }

  run();
  return {
    ready: () => (open ? Promise.resolve() : new Promise<void>((resolve) => waiting.push(resolve))),
    stop() {
      stopped = true;
      cancelRetry?.();
      controller?.abort();
      for (const wake of waiting) wake();
      waiting = [];
    },
  };
}
