import { z } from "zod";
import { callTool, McpHttpError, McpProtocolError } from "../mcp/client";
import { safeFetch, type SafeFetchOptions, type SafeResponse } from "../net/safe-fetch";
import { connectorBody, connectorHeaders } from "./http-request";
import type { HttpConnector, WhatsAppMessage } from "./whatsapp";

/**
 * Sending through DeskcommCRM. Stored configuration selects the path (#330, slice 2).
 * - **Without `crmUrl`**, older installations keep the `webhook` format (`{ to, text, callId }`,
 *   POST JSON with Bearer authentication) to the operator's URL, which may be an intermediary they
 *   run.
 * - **With `crmUrl`**, use the CRM contract. `POST /api/v1/messages` takes `phone_number` and
 *   `body` (melgarafael/DeskcommCRM#4522), and the CRM chooses the channel. If `channelSessionId`
 *   is set, first open the conversation with `POST /api/v1/conversations/open-with-contact` and
 *   send the returned `conversation_id`. This lets the message leave from an SMS number. Both
 *   routes require a `dsk_` token with `mcp:write`. An MCP-only token (`aud:mcp`) is refused
 *   outside `/api/mcp`, and the refusal reaches this connector as an HTTP error. `Idempotency-Key`
 *   protects message sending. Opening a conversation finds or creates it, so repeating it cannot
 *   duplicate the conversation.
 */
export async function sendViaDeskcomm(connector: HttpConnector, message: WhatsAppMessage, net: SafeFetchOptions): Promise<SafeResponse> {
  if (connector.crmUrl === undefined) {
    return safeFetch(connector.url, { method: "POST", headers: connectorHeaders(connector.token, message), body: connectorBody(message) }, net);
  }

  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${connector.token}` };
  const crm = (path: string) => new URL(path, connector.crmUrl).toString();

  let target: { phone_number: string } | { conversation_id: string } = { phone_number: message.to };
  if (connector.channelSessionId !== undefined) {
    const opened = await safeFetch(
      crm("/api/v1/conversations/open-with-contact"),
      { method: "POST", headers: auth, body: JSON.stringify({ phone_number: message.to, channel_session_id: connector.channelSessionId }) },
      net,
    );
    if (!opened.ok) return opened;
    const conversationId = conversationOf(opened.body);
    // Treat a malformed 2xx as a refusal so the caller does not report it as sent.
    if (conversationId === null) return { ...opened, ok: false, status: 502 };
    target = { conversation_id: conversationId };
  }

  return safeFetch(crm("/api/v1/messages"), { method: "POST", headers: connectorHeaders(connector.token, message), body: JSON.stringify({ ...target, body: message.text }) }, net);
}

const opened = z.looseObject({ data: z.looseObject({ conversation_id: z.uuid() }) });

function conversationOf(body: string): string | null {
  try {
    const parsed = opened.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.data.conversation_id : null;
  } catch {
    return null;
  }
}

/**
 * Result of checking a CRM endpoint.
 * - `ok`: responded in the expected shape.
 * - `refused`: HTTP 401 or 403, so the token does not work on this endpoint, for example an
 *   MCP-only token on REST.
 * - `unreachable`: the request did not reach the endpoint or received no response, such as a
 *   private address, network failure, or timeout.
 * - `unexpected`: returned another HTTP error or a malformed response.
 */
export type DeskcommPortResult = "ok" | "refused" | "unreachable" | "unexpected";

/** CRM messaging channel as displayed in the panel. */
export interface DeskcommChannel {
  id: string;
  provider: string;
  name: string | null;
  phone: string | null;
}

export interface DeskcommCheck {
  /**
   * `POST {crmUrl}/api/mcp`, the calendar endpoint. Calls the read-only `crm_list_event_types`
   * tool.
   */
  mcp: DeskcommPortResult;
  /** `GET {crmUrl}/api/v1/channel-sessions`, a porta REST, a mesma do envio. */
  rest: DeskcommPortResult;
  /** Messaging channels returned by the CRM. Empty unless the REST endpoint returned `ok`. */
  channels: DeskcommChannel[];
}

/** Timeout for each endpoint in the check. */
export const DESKCOMM_CHECK_TIMEOUT_SECONDS = 10;
/** Maximum number of channels returned by the check. */
export const DESKCOMM_CHECK_MAX_CHANNELS = 50;

const channelList = z.looseObject({
  data: z.array(z.looseObject({ id: z.uuid(), provider: z.string().max(40), display_name: z.string().nullish(), phone_number: z.string().nullish() })),
});

/**
 * Checks both CRM endpoints with the same token using read-only requests (#330, slice 2b). Sending
 * messages and creating contacts use REST, and the calendar uses MCP. An MCP-only token (`aud:mcp`)
 * works with MCP and is refused by REST. The panel reports that difference. No writes reach the
 * CRM. Each endpoint returns its own result without throwing.
 */
export async function checkDeskcomm(crm: { crmUrl: string; token: string }, net: SafeFetchOptions): Promise<DeskcommCheck> {
  const at = (path: string) => new URL(path, crm.crmUrl).toString();
  const timeoutMs = DESKCOMM_CHECK_TIMEOUT_SECONDS * 1000;
  const [mcp, rest] = await Promise.all([checkMcp(at("/api/mcp"), crm.token, { ...net, timeoutMs }), checkRest(at("/api/v1/channel-sessions"), crm.token, { ...net, timeoutMs })]);
  return { mcp, rest: rest.result, channels: rest.channels };
}

async function checkMcp(url: string, token: string, net: SafeFetchOptions): Promise<DeskcommPortResult> {
  try {
    const result = await callTool({ slug: "deskcomm", url, secret: `Bearer ${token}`, timeoutSeconds: DESKCOMM_CHECK_TIMEOUT_SECONDS }, "crm_list_event_types", {}, net);
    return result.isError ? "unexpected" : "ok";
  } catch (error) {
    if (error instanceof McpHttpError) return error.status === 401 || error.status === 403 ? "refused" : "unexpected";
    if (error instanceof McpProtocolError) return "unexpected";
    return "unreachable";
  }
}

async function checkRest(url: string, token: string, net: SafeFetchOptions): Promise<{ result: DeskcommPortResult; channels: DeskcommChannel[] }> {
  let response: SafeResponse;
  try {
    response = await safeFetch(url, { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, { ...net, redirect: "error" });
  } catch {
    return { result: "unreachable", channels: [] };
  }
  if (response.status === 401 || response.status === 403) return { result: "refused", channels: [] };
  if (!response.ok || response.truncated) return { result: "unexpected", channels: [] };
  let parsed: z.infer<typeof channelList>;
  try {
    const read = channelList.safeParse(JSON.parse(response.body));
    if (!read.success) return { result: "unexpected", channels: [] };
    parsed = read.data;
  } catch {
    return { result: "unexpected", channels: [] };
  }
  const channels = parsed.data.slice(0, DESKCOMM_CHECK_MAX_CHANNELS).map((channel) => ({ id: channel.id, provider: channel.provider, name: channel.display_name ?? null, phone: channel.phone_number ?? null }));
  return { result: "ok", channels };
}
