import { decryptSecret, TRUST_CALLER_ID_KEY, WHATSAPP_CONNECTOR_KEY, type OrgQuery } from "@deskvoice/core";
import { z } from "zod";
import { safeFetch, type SafeFetchOptions, type SafeResponse } from "../net/safe-fetch";
import { connectorBody, connectorHeaders } from "./http-request";
import { readSetting } from "../settings";
import { sendViaDeskcomm } from "./deskcomm";
import { sendViaWaha, wahaFromEnv, wahaSessionName, type WahaOptions } from "./waha";

export { TRUST_CALLER_ID_KEY, WHATSAPP_CONNECTOR_KEY };
export { checkDeskcomm, DESKCOMM_CHECK_MAX_CHANNELS, DESKCOMM_CHECK_TIMEOUT_SECONDS, type DeskcommChannel, type DeskcommCheck, type DeskcommPortResult } from "./deskcomm";

// Stored in `settings`. Encrypt `token` with `encryptSecret` and store the rest in plaintext. For
// `waha` (a number connected by QR Code), the installation supplies the address and key. It has no
// `url` or `token`, and reading ignores any stored `url`. For `deskcomm`, optional `crmUrl` selects
// the CRM contract, and `channelSessionId` selects the sending channel. Without `crmUrl`, behavior
// stays the same and `channelSessionId` has no effect on its own.
const stored = z.discriminatedUnion("type", [
  z.object({ type: z.literal("deskcomm"), url: z.url(), token: z.string().min(1), crmUrl: z.url({ protocol: /^https?$/ }).optional(), channelSessionId: z.uuid().optional() }),
  z.object({ type: z.literal("webhook"), url: z.url(), token: z.string().min(1) }),
  z.object({ type: z.literal("waha") }),
]);

/** Connector that uses an address supplied by the operator. */
export interface HttpConnector {
  type: "deskcomm" | "webhook";
  url: string;
  /** Decrypted value. */
  token: string;
  /**
   * For `deskcomm` only. If the CRM address is set, sending uses the CRM contract and ignores
   * `url`.
   */
  crmUrl?: string;
  /**
   * For `deskcomm` with `crmUrl` only. Selects the CRM channel that sends the message. When
   * omitted, the CRM chooses.
   */
  channelSessionId?: string;
}
export type WhatsAppConnector = HttpConnector | { type: "waha"; /** WAHA session name. */ session: string };

/** Injected message-sending dependencies. Tests use fakes for all of them. */
export interface WhatsAppDeps extends SafeFetchOptions {
  /** Access to the installation's WAHA. Defaults to the key in the process environment. */
  waha?: WahaOptions;
}

export interface WhatsAppMessage {
  to: string;
  text: string;
  callId?: string | null;
  /** Retry-safe key (`Idempotency-Key`) for HTTP connectors. */
  idempotencyKey?: string;
}

export async function hasWhatsAppConnector(q: OrgQuery): Promise<boolean> {
  return (await readSetting(q, WHATSAPP_CONNECTOR_KEY)) !== null;
}

/**
 * The organization's connector, or `null` if none is configured. Malformed configuration raises an
 * error.
 */
export async function loadWhatsAppConnector(q: OrgQuery, secretKey: Buffer): Promise<WhatsAppConnector | null> {
  const value = await readSetting(q, WHATSAPP_CONNECTOR_KEY);
  if (value === null) return null;
  const parsed = stored.safeParse(value);
  if (!parsed.success) throw new Error(`Setting ${WHATSAPP_CONNECTOR_KEY} is malformed: expected { type: 'deskcomm' | 'webhook', url, token, crmUrl?, channelSessionId? } or { type: 'waha' }`);
  if (parsed.data.type === "waha") return { type: "waha", session: wahaSessionName(q.organizationId) };
  return { ...parsed.data, token: decryptSecret(parsed.data.token, secretKey) };
}

/**
 * Sends the message through the connector. Throws if the destination refuses, so the caller can
 * decide what to say. `addressVerified: false` is possible only for a number connected by QR Code
 * when WhatsApp could not verify the recipient address before sending.
 */
export async function sendWhatsApp(connector: WhatsAppConnector, message: WhatsAppMessage, net: WhatsAppDeps = {}): Promise<{ addressVerified: boolean }> {
  if (connector.type === "waha") return sendViaWaha(net.waha ?? wahaFromEnv(), connector.session, message);
  const response = connector.type === "deskcomm" ? await sendViaDeskcomm(connector, message, net) : await sendViaWebhook(connector, message, net);
  if (!response.ok) throw new Error(`WhatsApp connector (${connector.type}) answered HTTP ${response.status}`);
  return { addressVerified: true };
}

function sendViaWebhook(connector: HttpConnector, message: WhatsAppMessage, net: SafeFetchOptions): Promise<SafeResponse> {
  const body = connectorBody(message);
  return safeFetch(connector.url, { method: "POST", headers: connectorHeaders(connector.token, message), body }, net);
}
