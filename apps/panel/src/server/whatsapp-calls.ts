import type { OrgQuery } from "@deskvoice/core";
import { encode } from "uqr";
import { z } from "zod";
import { ApiError, type ServerDeps, type Session } from "./context";
import { readServiceView, type ServiceView } from "./update";
import { voiceRequest } from "./voice";
import { notice, type ConnectionStatus, type Org } from "./whatsapp";

/**
 * Calling over WhatsApp (WaCalls): install the service, pair a number with a QR code, choose the answering
 * agent, disconnect, and remove. The voice process answers calls.
 *
 * The panel asks the voice process, which alone has the token (`apps/voice/src/whatsapp-calls.ts`), to speak
 * to WaCalls. The browser receives only status and a QR code image.
 *
 * The rest follows WhatsApp via QR code (`server/whatsapp.ts`). The panel saves the organization's request
 * and the kit agent starts or removes the service. On each poll, the panel compares the current WaCalls
 * status with the saved status to turn "conectou" and "caiu" into notifications.
 */
export type CallsFailure = "logged_out" | "qr_expired" | "pairing_failed" | "missing";

export interface WhatsAppCallsView extends ServiceView {
  /** `false` means voice has no token for WaCalls, for example after an old updater ran or in development. */
  available: boolean;
  status: ConnectionStatus;
  failure: CallsFailure | null;
  phone: string | null;
  connectedAt: Date | null;
  /** The answering agent. With null, no one answers and the phone keeps ringing. */
  agentId: string | null;
  /** QR code image ready for a `<img>`. Only in `qr`. */
  qr: string | null;
  /** Connected messaging number (WhatsApp via QR code), so the panel can identify the same device. */
  messagesPhone: string | null;
}

interface Row {
  status: ConnectionStatus;
  failure: CallsFailure | null;
  phone: string | null;
  connectedAt: Date | null;
  agentId: string | null;
}
export interface CallsStored extends ServiceView {
  row: Row | null;
  messagesPhone: string | null;
}

const ROW = `status, failure, phone_e164 as phone, connected_at as "connectedAt", agent_id as "agentId"`;

/** Session name in WaCalls, which the voice process also uses (`wacallsSessionName`). */
const sessionName = (organizationId: string): string => `deskvoice_${organizationId}`;

const voiceState = z.object({
  session: z
    .object({
      id: z.string(),
      status: z.enum(["starting", "qr", "connected", "logged_out"]),
      qr: z.string().nullable(),
      phone: z.string().nullable(),
    })
    .nullable(),
});
type VoiceState = z.infer<typeof voiceState>;

export async function readCallsStored(q: OrgQuery, now: Date): Promise<CallsStored> {
  const row = await q.one<Row & { wanted: boolean }>(`select ${ROW}, service_wanted as wanted from whatsapp_call_sessions`);
  const messages = await q.one<{ phone: string | null }>("select phone_e164 as phone from whatsapp_sessions where status = 'connected'");
  return { row, messagesPhone: messages?.phone ?? null, ...(await readServiceView(q, "whatsapp_calls", row?.wanted ?? false, now)) };
}

const view = (stored: CallsStored, available: boolean, qr: string | null = null): WhatsAppCallsView => ({
  available,
  service: stored.service,
  serviceReason: stored.serviceReason,
  serviceWarning: stored.serviceWarning,
  disk: stored.disk,
  agent: stored.agent,
  status: stored.row?.status ?? "disconnected",
  failure: stored.row?.failure ?? null,
  phone: stored.row?.phone ?? null,
  connectedAt: stored.row?.connectedAt ?? null,
  agentId: stored.row?.agentId ?? null,
  qr,
  messagesPhone: stored.messagesPhone,
});

/** Ask the voice process. The panel maps its refusal to known wording and the message retains the technical detail. */
async function ask(deps: ServerDeps, action: "state" | "connect" | "disconnect", organizationId: string): Promise<VoiceState> {
  try {
    return await voiceRequest(deps, "POST", `/whatsapp-calls/${action}`, voiceState, { organizationId });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "wacalls_not_configured") throw new ApiError(409, "whatsapp_calls_unavailable", error.message);
    throw new ApiError(502, "whatsapp_calls_service_down", error.message);
  }
}

/**
 * Render the QR code from SVG as a `data:` image. Use the default SVG module color and the panel frame's
 * background (`bg-qr-surface`), which is light in both themes.
 */
export function qrImage(text: string): string {
  const { size, data } = encode(text, { border: 1 });
  const path = data.flatMap((line, y) => line.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : []))).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path d="${path}"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function fromVoice(state: VoiceState, before: Row): Pick<Row, "status" | "failure"> {
  const session = state.session;
  if (!session) return { status: "failed", failure: "missing" };
  if (session.status === "connected") return { status: "connected", failure: null };
  if (session.status === "qr") return { status: "qr", failure: null };
  if (session.status === "starting") return { status: "starting", failure: null };
  // `logged_out` with QR visible means the code expired. Before any QR, it means WhatsApp ended pairing, for
  // example when it rejects the client. After connection, it means the device was unlinked.
  if (before.status === "qr") return { status: "failed", failure: "qr_expired" };
  if (before.status === "starting") return { status: "failed", failure: "pairing_failed" };
  return { status: "failed", failure: "logged_out" };
}

/** Save the status reported by WaCalls and notify on changes. Lock the row so concurrent polls cannot produce duplicate notices. */
async function record(q: OrgQuery, now: Date, state: VoiceState): Promise<Row | null> {
  const before = await q.one<Row>(`select ${ROW} from whatsapp_call_sessions for update`);
  // If the person disconnected on purpose while polling WaCalls, honor their choice.
  if (!before || before.status === "disconnected") return before;
  const next = fromVoice(state, before);
  if (next.status === before.status) return before;
  const phone = state.session?.phone ?? before.phone;
  const after = await q.one<Row>(
    `update whatsapp_call_sessions set status = $1, failure = $2, phone_e164 = $3, wacalls_session_id = coalesce($5, wacalls_session_id),
       connected_at = case when $1 = 'connected' then $4 else connected_at end, updated_at = $4 returning ${ROW}`,
    [next.status, next.failure, phone, now, state.session?.id ?? null],
  );
  const number = phone ? ` ${phone}` : "";
  if (next.status === "connected") {
    await notice(
      q,
      now,
      before.agentId
        ? `WhatsApp calling${number} connected. Call from another number to check that the selected agent answers. If only your mobile phone rings, WhatsApp did not send the call to this device.`
        : `WhatsApp calling${number} connected. Choose an answering agent in Phone line. Until then, calls will keep ringing on your mobile phone.`,
    );
  } else if (next.status === "failed" && before.status === "connected") {
    await notice(
      q,
      now,
      `The number${number} disconnected from WhatsApp calling. Reconnect in Phone line. WhatsApp disconnects linked devices when your main phone has been idle for more than 14 days.`,
    );
  } else if (next.status === "failed" && next.failure === "pairing_failed") {
    await notice(q, now, "WhatsApp ended the connection attempt before showing a QR code. Try again in Phone line. If it happens again, update Arcanex Voice.");
  } else if (next.status === "failed") {
    await notice(q, now, "The QR code for WhatsApp calling expired before it was scanned. Try again in Phone line.");
  }
  return after;
}

/**
 * State for the panel. While connecting, ask the voice process and save changes. `withQr` is required so
 * each caller decides whether the response includes a QR code. `false` is used by Health on each open tab
 * every minute and by support sessions, which see status without receiving pairing material
 * (`!session.support`).
 */
export async function observeCalls(deps: ServerDeps, org: Org, organizationId: string, options: { withQr: boolean }): Promise<WhatsAppCallsView> {
  const { withQr } = options;
  const stored = await org((q) => readCallsStored(q, deps.clock.now()));
  // If the service is down there is no WaCalls, and if it was never requested it has no session.
  if (stored.service !== "running" || !stored.row) return view(stored, true);
  let state: VoiceState;
  try {
    state = await ask(deps, "state", organizationId);
  } catch (error) {
    if (error instanceof ApiError && error.code === "whatsapp_calls_unavailable") return view(stored, false);
    throw error;
  }
  if (stored.row.status === "disconnected") {
    // The database says "desconectado", but pairing persists in a volume after service removal. Reinstalling
    // WaCalls may restore the old number. Honor what the person requested.
    if (state.session) await ask(deps, "disconnect", organizationId);
    return view(stored, true);
  }
  const row = await org((q) => record(q, deps.clock.now(), state));
  const qr = withQr && row?.status === "qr" && state.session?.qr ? qrImage(state.session.qr) : null;
  return view({ ...stored, row }, true, qr);
}

/** Ask WaCalls for a new session through the voice process. The QR code arrives afterward. */
export async function connectCalls(deps: ServerDeps, org: Org, session: Session, stored: CallsStored): Promise<WhatsAppCallsView> {
  if (stored.service !== "running") throw new ApiError(409, "whatsapp_calls_service_absent", "The WhatsApp calls service is not running on this server: install it first.");
  const state = await ask(deps, "connect", session.organizationId);
  const now = deps.clock.now();
  await org((q) =>
    q.exec(
      `insert into whatsapp_call_sessions (organization_id, session_name, status, service_wanted, wacalls_session_id, updated_at) values ($1, $2, 'starting', true, $3, $4)
       on conflict (organization_id) do update set status = 'starting', failure = null, wacalls_session_id = excluded.wacalls_session_id, updated_at = excluded.updated_at`,
      [q.organizationId, sessionName(session.organizationId), state.session?.id ?? null, now],
    ),
  );
  return observeCalls(deps, org, session.organizationId, { withQr: !session.support });
}

/** Unlink the device so it disappears from "Aparelhos conectados", and delete the session from WaCalls. */
export async function disconnectCalls(deps: ServerDeps, org: Org, session: Session): Promise<WhatsAppCallsView> {
  await ask(deps, "disconnect", session.organizationId);
  const now = deps.clock.now();
  return org(async (q) => {
    const before = await q.one<Row>(`select ${ROW} from whatsapp_call_sessions for update`);
    await q.exec("update whatsapp_call_sessions set status = 'disconnected', failure = null, phone_e164 = null, connected_at = null, wacalls_session_id = null, updated_at = $1", [now]);
    if (before && before.status !== "disconnected") {
      await notice(q, now, `${session.name} disconnected WhatsApp calling${before.phone ? ` ${before.phone}` : ""}.`);
    }
    return view(await readCallsStored(q, now), true);
  });
}

/**
 * Select the agent for calls over WhatsApp, or select no agent. Apply from the next call onward and keep the
 * answering agent on active calls. The organization-scoped foreign key rejects agents in other organizations
 * and maps to 404.
 */
export async function chooseCallsAgent(q: OrgQuery, session: Session, agentId: string | null, now: Date): Promise<void> {
  await q.exec(
    `insert into whatsapp_call_sessions (organization_id, session_name, agent_id, updated_at) values ($1, $2, $3, $4)
     on conflict (organization_id) do update set agent_id = excluded.agent_id, updated_at = excluded.updated_at`,
    [q.organizationId, sessionName(session.organizationId), agentId, now],
  );
}

function assertRemovable(row: Row | null): void {
  if (row && (row.status === "connected" || row.status === "qr" || row.status === "starting")) {
    throw new ApiError(409, "whatsapp_calls_connected", "A number is connected or connecting for WhatsApp calls: disconnect it before removing the service.");
  }
}

/**
 * Record a request for the service or remove the request. The agent downloads, starts, and removes it.
 * Removal is allowed only with no connected number. First try to clear any session in WaCalls because a
 * dropped connection can leave pairing in its retained volume. Continue removal if the service is
 * unavailable.
 */
export async function changeCallsService(deps: ServerDeps, org: Org, session: Session, wanted: boolean): Promise<WhatsAppCallsView> {
  const now = deps.clock.now();
  if (!wanted) {
    const stored = await org((q) => readCallsStored(q, now));
    assertRemovable(stored.row);
    if (stored.service === "running" && stored.row) {
      try {
        await ask(deps, "disconnect", session.organizationId);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        process.stderr.write(`[panel] could not undo the WhatsApp calls session before removing the service: ${error.message}\n`);
      }
    }
  }
  await org(async (q) => {
    const row = await q.one<Row>(`select ${ROW} from whatsapp_call_sessions for update`);
    if (!wanted) assertRemovable(row);
    await q.exec(
      `insert into whatsapp_call_sessions (organization_id, session_name, service_wanted, updated_at) values ($1, $2, $3, $4)
       on conflict (organization_id) do update set service_wanted = excluded.service_wanted, updated_at = excluded.updated_at,
         status = case when excluded.service_wanted then whatsapp_call_sessions.status else 'disconnected' end,
         failure = case when excluded.service_wanted then whatsapp_call_sessions.failure end,
         phone_e164 = case when excluded.service_wanted then whatsapp_call_sessions.phone_e164 end,
         connected_at = case when excluded.service_wanted then whatsapp_call_sessions.connected_at end,
         wacalls_session_id = case when excluded.service_wanted then whatsapp_call_sessions.wacalls_session_id end`,
      [q.organizationId, sessionName(session.organizationId), wanted, now],
    );
    await notice(
      q,
      now,
      wanted
        ? `${session.name} requested WhatsApp calling. The server will download and start it in a few minutes.`
        : `${session.name} requested removal of WhatsApp calling. The server will free the memory and disk space shortly.`,
    );
  });
  return observeCalls(deps, org, session.organizationId, { withQr: !session.support });
}
