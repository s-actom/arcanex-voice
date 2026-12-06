import { enqueueTask, withOrg, type OrgQuery } from "@deskvoice/core";
import { checkDeskcomm, loadWhatsAppConnector, sendWhatsApp, type DeskcommCheck } from "@deskvoice/tools/whatsapp";
import { WahaError, sendViaWaha, wahaEnsureSession, wahaGetQr, wahaGetSession, wahaLogoutSession, wahaSessionName, wahaStartSession, wahaStopSession, type WahaSession } from "@deskvoice/tools/waha";
import { z } from "zod";
import en from "../i18n/en/whatsapp";
import es from "../i18n/es/whatsapp";
import type { Locale } from "../i18n/locales";
import ptBR from "../i18n/pt-BR/whatsapp";
import { ApiError, type ServerDeps, type Session } from "./context";
import { readServiceView, type ServiceView } from "./update";

/**
 * WhatsApp using a QR code. The panel alone speaks to WAHA on behalf of the page. The browser gets status
 * and the QR code image without its address or key.
 *
 * The service (WAHA) exists only on the server that requested it. The panel keeps away from Docker and
 * stores the organization's request. The kit agent (`install/agent.sh`) reads a boolean, starts or removes
 * the container, and reports status on its next check-in (`server/update.ts`).
 *
 * In this slice, WAHA sends no webhook. On each poll the panel compares current WAHA status with the saved
 * state and turns "conectou" and "caiu" into notices. A drop while the panel is closed appears on the next
 * poll.
 */
export const CONNECTOR_KEY = "whatsapp.connector";
// Send the test message in the clicker's panel language.
const TEST_MESSAGE: Record<Locale, string> = { "pt-BR": ptBR.testMessage, en: en.testMessage, es: es.testMessage };

export type ConnectionStatus = "disconnected" | "starting" | "qr" | "connected" | "failed";
/** Why the state is `failed`: WAHA status, a missing session, or a QR code nobody scanned. */
export type Failure = "FAILED" | "STOPPED" | "missing" | "qr_expired";

export interface WhatsAppView extends ServiceView {
  /** `false` means the installation has no service key, possibly after using an old updater or in development. */
  available: boolean;
  status: ConnectionStatus;
  failure: Failure | null;
  phone: string | null;
  connectedAt: Date | null;
  /** QR code image ready for a `<img>`. Only in `qr`. */
  qr: string | null;
  /** Saved connector of another type. Connecting a number replaces it. */
  replaces: { type: string; url: string } | null;
}

interface Row {
  status: ConnectionStatus;
  failure: Failure | null;
  phone: string | null;
  connectedAt: Date | null;
}
export interface Stored extends ServiceView {
  row: Row | null;
  replaces: WhatsAppView["replaces"];
}
export type Org = <T>(fn: (q: OrgQuery) => Promise<T>) => Promise<T>;

const ROW = `status, failure, phone_e164 as phone, connected_at as "connectedAt"`;
const httpConnector = z.object({ type: z.enum(["deskcomm", "webhook"]), url: z.string() });

export async function readStored(q: OrgQuery, now: Date): Promise<Stored> {
  const row = await q.one<Row & { wanted: boolean }>(`select ${ROW}, service_wanted as wanted from whatsapp_sessions`);
  const setting = await q.one<{ value: unknown }>("select value from settings where key = $1", [CONNECTOR_KEY]);
  const other = httpConnector.safeParse(setting?.value);
  return {
    row,
    replaces: other.success ? { type: other.data.type, url: other.data.url } : null,
    ...(await readServiceView(q, "whatsapp", row?.wanted ?? false, now)),
  };
}

const view = (stored: Stored, available: boolean, qr: string | null = null): WhatsAppView => ({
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
  qr,
  replaces: stored.replaces,
});

/** Map a WAHA failure to wording the panel knows. Keep technical detail in the message for logging. */
async function waha<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof WahaError)) throw error;
    if (error.code === "not_configured") throw new ApiError(409, "whatsapp_unavailable", error.message);
    if (error.code === "session_not_working") throw new ApiError(409, "whatsapp_not_connected", error.message);
    if (error.code === "number_not_on_whatsapp") throw new ApiError(400, "whatsapp_number_not_found", error.message);
    throw new ApiError(502, "whatsapp_service_down", error.message);
  }
}

/** Queue a panel notification for the organization. */
export async function notice(q: OrgQuery, now: Date, body: string): Promise<void> {
  const row = await q.one<{ id: string }>("insert into notifications (organization_id, channel, body, created_at) values ($1, 'panel', $2, $3) returning id", [q.organizationId, body, now]);
  if (row) await enqueueTask(q, { kind: "deliver_notification", payload: { notificationId: row.id }, runAt: now });
}

function fromWaha(session: WahaSession | null): Pick<Row, "status" | "failure"> {
  if (!session) return { status: "failed", failure: "missing" };
  if (session.status === "WORKING") return { status: "connected", failure: null };
  if (session.status === "SCAN_QR_CODE") return { status: "qr", failure: null };
  if (session.status === "STARTING") return { status: "starting", failure: null };
  return { status: "failed", failure: session.status };
}

/**
 * Save status reported by WAHA and notify on changes. Lock the row so concurrent reads cannot duplicate a
 * notice.
 */
async function record(q: OrgQuery, now: Date, session: WahaSession | null): Promise<Row | null> {
  const before = await q.one<Row>(`select ${ROW} from whatsapp_sessions for update`);
  // If the person disconnected on purpose during the WAHA poll, honor their choice.
  if (!before || before.status === "disconnected") return before;
  const next = fromWaha(session);
  if (next.status === before.status) return before;
  const waiting = before.status === "qr" || before.status === "starting";
  const failure = next.status === "failed" && waiting && next.failure === "FAILED" ? "qr_expired" : next.failure;
  const phone = session?.phone ?? before.phone;
  const after = await q.one<Row>(
    `update whatsapp_sessions set status = $1, failure = $2, phone_e164 = $3, connected_at = case when $1 = 'connected' then $4 else connected_at end, updated_at = $4 returning ${ROW}`,
    [next.status, failure, phone, now],
  );
  if (next.status === "connected") {
    await notice(q, now, `WhatsApp connected${phone ? `: ${phone}` : ""}. Notifications and agent messages will now be sent from this number.`);
  } else if (next.status === "failed" && before.status === "connected") {
    await notice(q, now, `WhatsApp${phone ? ` ${phone}` : ""} disconnected. To resume sending notifications and messages, reconnect a number in Settings → WhatsApp.`);
  } else if (next.status === "failed") {
    await notice(q, now, "WhatsApp could not connect. The QR code expired or the connection failed. Try again in Settings → WhatsApp.");
  }
  return after;
}

/**
 * State for the panel. While connecting, ask WAHA and save changes. That write generates the
 * "o WhatsApp caiu" notice even when Settings is closed.
 *
 * `withQr` is required so each caller decides whether the response includes a QR code. `false` is used for
 * Health, which reads once a minute per open tab without requesting an image, and support sessions, which
 * see state but never pairing material (`!session.support`).
 */
export async function observe(deps: ServerDeps, org: Org, organizationId: string, options: { withQr: boolean }): Promise<WhatsAppView> {
  const { withQr } = options;
  const stored = await org((q) => readStored(q, deps.clock.now()));
  if (!deps.waha.apiKey) return view(stored, false);
  // There is no WAHA when the service is down. Without a request, there is no session to query.
  if (stored.service !== "running" || !stored.row) return view(stored, true);
  const name = wahaSessionName(organizationId);
  const session = await waha(() => wahaGetSession(deps.waha, name));
  if (stored.row.status === "disconnected") {
    // The database says "desconectado" but WAHA has the actual state. Pairing is stored in a volume that
    // survives removal, so a reinstalled WAHA may resume an old session and leave a number connected without
    // showing it in the panel. Honor the user's disconnect request by clearing the leftover session.
    if (session && session.status !== "STOPPED") {
      await waha(async () => {
        await wahaLogoutSession(deps.waha, name);
        await wahaStopSession(deps.waha, name);
      });
    }
    return view(stored, true);
  }
  const row = await org((q) => record(q, deps.clock.now(), session));
  let qr: string | null = null;
  if (withQr && row?.status === "qr") {
    try {
      qr = `data:image/png;base64,${await wahaGetQr(deps.waha, name)}`;
    } catch (error) {
      // WAHA may reject the image request between codes or while scanning finishes. The panel skips the
      // image for one cycle and gets the new state on its next poll.
      if (!(error instanceof WahaError && error.code === "rejected")) throw error;
    }
  }
  return view({ ...stored, row }, true, qr);
}

/**
 * Start connecting by creating a session in WAHA and selecting the connected number as the organization's
 * connector. Restart a failed session from scratch by stopping, logging out, and starting again. WhatsApp
 * may have revoked the old pairing, in which case that session would never request a new QR code.
 */
export async function connect(deps: ServerDeps, org: Org, session: Session, stored: Stored, replace: boolean): Promise<WhatsAppView> {
  if (stored.service !== "running") throw new ApiError(409, "whatsapp_service_absent", "The WhatsApp service is not running on this server: install it first.");
  if (stored.replaces && !replace) throw new ApiError(409, "connector_replace_required", "Another WhatsApp connector is configured: confirm replacing it.");
  const name = wahaSessionName(session.organizationId);
  await waha(async () => {
    const current = await wahaGetSession(deps.waha, name);
    if (current?.status === "FAILED") {
      await wahaStopSession(deps.waha, name);
      await wahaLogoutSession(deps.waha, name);
    }
    await wahaEnsureSession(deps.waha, name);
    await wahaStartSession(deps.waha, name);
  });
  const now = deps.clock.now();
  await org(async (q) => {
    await q.exec(
      `insert into whatsapp_sessions (organization_id, session_name, status, service_wanted, updated_at) values ($1, $2, 'starting', true, $3)
       on conflict (organization_id) do update set status = 'starting', failure = null, updated_at = excluded.updated_at`,
      [q.organizationId, name, now],
    );
    await q.exec(
      `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, false, $4)
       on conflict (organization_id, key) do update set value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at`,
      [q.organizationId, CONNECTOR_KEY, JSON.stringify({ type: "waha" }), now],
    );
  });
  return observe(deps, org, session.organizationId, { withQr: !session.support });
}

/** Unpair the device, removing it from "Dispositivos conectados", stop the session, and remove the connector. */
export async function disconnect(deps: ServerDeps, org: Org, session: Session): Promise<WhatsAppView> {
  const name = wahaSessionName(session.organizationId);
  await waha(async () => {
    // Order matters. Log out while the session is still connected so it unlinks the device in WhatsApp.
    await wahaLogoutSession(deps.waha, name);
    await wahaStopSession(deps.waha, name);
  });
  const now = deps.clock.now();
  return org(async (q) => {
    const before = await q.one<Row>(`select ${ROW} from whatsapp_sessions for update`);
    await q.exec("update whatsapp_sessions set status = 'disconnected', failure = null, phone_e164 = null, connected_at = null, updated_at = $1", [now]);
    await q.exec("delete from settings where key = $1 and value->>'type' = 'waha'", [CONNECTOR_KEY]);
    if (before && before.status !== "disconnected") {
      await notice(q, now, `${session.name} disconnected WhatsApp${before.phone ? ` ${before.phone}` : ""}. WhatsApp notifications and messages will resume when a number is connected.`);
    }
    return view(await readStored(q, now), true);
  });
}

/**
 * How the route handles install or removal. Before removal, try to unpair anything left in WAHA. A dropped
 * connection can leave the phone showing the device in "Dispositivos conectados" and pairing in the retained
 * volume. If WAHA is down, continue removal and ask the person to check the phone.
 */
export async function changeService(deps: ServerDeps, org: Org, session: Session, wanted: boolean): Promise<WhatsAppView> {
  if (!wanted) {
    const stored = await org((q) => readStored(q, deps.clock.now()));
    assertRemovable(stored.row);
    if (stored.service === "running" && stored.row && deps.waha.apiKey) {
      const name = wahaSessionName(session.organizationId);
      try {
        await wahaLogoutSession(deps.waha, name);
        await wahaStopSession(deps.waha, name);
      } catch (error) {
        if (!(error instanceof WahaError)) throw error;
        process.stderr.write(`[panel] could not log the WhatsApp session out before removing the service: ${error.message}\n`);
      }
    }
  }
  await org((q) => setServiceWanted(q, session, wanted, deps.clock.now()));
  return observe(deps, org, session.organizationId, { withQr: !session.support });
}

function assertRemovable(row: Row | null): void {
  if (row && (row.status === "connected" || row.status === "qr" || row.status === "starting")) {
    throw new ApiError(409, "whatsapp_connected", "A WhatsApp number is connected or connecting: disconnect it before removing the service.");
  }
}

/**
 * Record whether this server should run WhatsApp. At the next check-in, the agent pulls the image and starts
 * or removes the container. Removal requires no connected number and also removes any `waha` connector left
 * by a dropped connection.
 */
async function setServiceWanted(q: OrgQuery, session: Session, wanted: boolean, now: Date): Promise<void> {
  const row = await q.one<Row>(`select ${ROW} from whatsapp_sessions for update`);
  if (!wanted) assertRemovable(row);
  await q.exec(
    `insert into whatsapp_sessions (organization_id, session_name, service_wanted, updated_at) values ($1, $2, $3, $4)
     on conflict (organization_id) do update set service_wanted = excluded.service_wanted, updated_at = excluded.updated_at,
       status = case when excluded.service_wanted then whatsapp_sessions.status else 'disconnected' end,
       failure = case when excluded.service_wanted then whatsapp_sessions.failure end,
       phone_e164 = case when excluded.service_wanted then whatsapp_sessions.phone_e164 end,
       connected_at = case when excluded.service_wanted then whatsapp_sessions.connected_at end`,
    [q.organizationId, wahaSessionName(session.organizationId), wanted, now],
  );
  if (!wanted) await q.exec("delete from settings where key = $1 and value->>'type' = 'waha'", [CONNECTOR_KEY]);
  await notice(
    q,
    now,
    wanted
      ? `${session.name} requested the WhatsApp service. The server will download and start it in a few minutes.`
      : `${session.name} requested removal of the WhatsApp service. This disconnects the number and frees memory and disk space shortly.`,
  );
}

/**
 * Send a test message to the signed-in user's WhatsApp. Use the configured connector as notifications do,
 * including the number paired by QR code if that connector is selected.
 */
export async function sendTest(deps: ServerDeps, session: Session, to: string | null, locale: Locale): Promise<{ to: string; addressVerified: boolean }> {
  if (!to) throw new ApiError(400, "whatsapp_contact_required", "Save your own WhatsApp number in My contact first.");
  const text = TEST_MESSAGE[locale];
  const connector = await withOrg(deps.db, session.organizationId, (q) => loadWhatsAppConnector(q, deps.secretKey));
  if (connector !== null && connector.type !== "waha") {
    try {
      const { addressVerified } = await sendWhatsApp(connector, { to, text }, { fetch: deps.fetch, lookup: deps.lookup });
      return { to, addressVerified };
    } catch (error) {
      // The panel displays its own destination refusal. Include the technical detail for logging.
      throw new ApiError(502, "whatsapp_connector_refused", error instanceof Error ? error.message : String(error));
    }
  }
  const { addressVerified } = await waha(() => sendViaWaha(deps.waha, wahaSessionName(session.organizationId), { to, text }));
  return { to, addressVerified };
}

/**
 * Check the CRM for connector `deskcomm` at both endpoints using the saved token (#330, slice 2b). MCP
 * handles scheduling, and REST handles messaging and contact creation. Return CRM messaging channels so the
 * panel can offer them by name. Do not send anything to the caller or return the token. Require the saved
 * CRM address. Without it, an old connector may use an intermediary and there is no CRM to check.
 */
export async function checkCrm(deps: ServerDeps, session: Session): Promise<DeskcommCheck> {
  const connector = await withOrg(deps.db, session.organizationId, (q) => loadWhatsAppConnector(q, deps.secretKey));
  if (connector === null || connector.type !== "deskcomm" || connector.crmUrl === undefined)
    throw new ApiError(409, "deskcomm_crm_not_configured", "Save the DeskcommCRM connector with the CRM address first.");
  return checkDeskcomm({ crmUrl: connector.crmUrl, token: connector.token }, { fetch: deps.fetch, lookup: deps.lookup });
}
