import { z } from "zod";
import { safeFetch, SafeFetchTimeoutError, UnsafeDestinationError, type SafeFetchOptions } from "../net/safe-fetch";
import type { WhatsAppConnector } from "./whatsapp";

/**
 * Stores a call summary as an internal note on the contact's DeskcommCRM conversation (#330, slice 3).
 *
 * Both requests use the connector's `dsk_` token with `mcp:write`.
 *
 * 1. `POST /api/v1/conversations/open-with-contact` with the caller's number and the connector's
 *    configured channel, if set. The CRM uses the number to find or create the contact and returns
 *    the conversation. `sendViaDeskcomm` uses the same request, and retries do not duplicate it.
 *    An unknown number becomes a contact. Without a channel, for a contact marked personal, or
 *    for a number without WhatsApp, the CRM refuses with 4xx and the note has no destination.
 * 2. `POST /api/v1/conversations/{id}/notes` with `{ body }`. Internal notes never go to WhatsApp
 *    or SMS. The route has accepted tokens since melgarafael/DeskcommCRM#4142, writes without
 *    attributing the note to a person, and records the action in the CRM audit log.
 *
 * The note route has no idempotency key, so the result says whether a retry is safe. Retry opening
 * the conversation on transient failures. Retry the note only when it definitely was not saved:
 * the token's 429 arrives before the write, and the network guard can refuse the address before
 * sending. A timeout, dropped connection, unreadable response, or 5xx leaves the outcome
 * `uncertain`. Do not retry. The proxy returning 502, 503, or 504 cannot tell whether the CRM wrote
 * the note. A 500 from the route is also inconclusive because the database can save the note and
 * lose its response.
 */

/** Maximum CRM note length (`createNoteSchema`, `body` up to 4096 characters). */
export const DESKCOMM_NOTE_MAX = 4096;

/**
 * Reasons a note was not saved.
 * - `no_crm`: the connector is not `deskcomm` with a CRM address, so nothing is sent.
 * - `no_conversation`: the CRM refused to open the conversation because of a missing channel, a
 *   personal contact, or an invalid number.
 * - `no_whatsapp`: the CRM refused to open the conversation because the number has no WhatsApp
 *   (422 `numero_sem_whatsapp`).
 * - `channel_unavailable`: the selected channel, or every channel when none is selected, is
 *   disabled or unavailable (409). Retry.
 * - `rate_limited`: the CRM token reached its write limit (429). Retry.
 * - `http`: the CRM returned an error, with `status`.
 * - `timeout`: the CRM did not respond in time.
 * - `unreachable`: the address did not respond or the network guard refused it.
 * - `uncertain`: the note request went out, and no response proves it was not saved (timeout,
 *   dropped connection, or 5xx).
 */
export type CallNoteFailure = "no_crm" | "no_conversation" | "no_whatsapp" | "channel_unavailable" | "rate_limited" | "http" | "timeout" | "unreachable" | "uncertain";

export type CallNoteResult =
  | { ok: true; status: number }
  /** `retry` means another attempt cannot duplicate the note and the error may resolve on its own. */
  | { ok: false; reason: CallNoteFailure; status?: number; retry: boolean };

const opened = z.looseObject({ data: z.looseObject({ conversation_id: z.uuid() }) });

function conversationOf(body: string): string | null {
  try {
    const parsed = opened.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.data.conversation_id : null;
  } catch {
    return null;
  }
}

const refusal = z.looseObject({ error: z.looseObject({ code: z.string() }) });

/** CRM error code (`{ error: { code } }`), or `null` for a malformed response. */
function errorCodeOf(body: string): string | null {
  try {
    const parsed = refusal.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.error.code : null;
  } catch {
    return null;
  }
}

/**
 * Opening a conversation finds or creates it. A retry cannot duplicate it, so retry transient
 * failures.
 */
function openFailure(status: number, body: string): CallNoteResult {
  if (status === 429) return { ok: false, reason: "rate_limited", status, retry: true };
  // `session_unavailable`: the channel selected in the panel exists but is disabled or offline.
  if (status === 409) return { ok: false, reason: "channel_unavailable", status, retry: true };
  if (status >= 500) return { ok: false, reason: "http", status, retry: true };
  // Any other 4xx is a CRM refusal. Retrying would produce the same result.
  return { ok: false, reason: errorCodeOf(body) === "numero_sem_whatsapp" ? "no_whatsapp" : "no_conversation", status, retry: false };
}

const networkFailure = (cause: unknown): "timeout" | "unreachable" => (cause instanceof SafeFetchTimeoutError ? "timeout" : "unreachable");

/**
 * Saves `body` as an internal note on the conversation for `phoneE164` in the connector's CRM. Does
 * not throw.
 */
export async function postCallNoteToDeskcomm(connector: WhatsAppConnector | null, note: { phoneE164: string; body: string }, net: SafeFetchOptions = {}): Promise<CallNoteResult> {
  if (connector === null || connector.type !== "deskcomm" || connector.crmUrl === undefined) return { ok: false, reason: "no_crm", retry: false };
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${connector.token}` };
  const crm = (path: string): string => new URL(path, connector.crmUrl).toString();

  let conversationId: string | null;
  try {
    const response = await safeFetch(
      crm("/api/v1/conversations/open-with-contact"),
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ phone_number: note.phoneE164, ...(connector.channelSessionId !== undefined && { channel_session_id: connector.channelSessionId }) }),
      },
      { ...net, redirect: "error" },
    );
    if (!response.ok) return openFailure(response.status, response.body);
    conversationId = conversationOf(response.body);
  } catch (cause) {
    // Opening a conversation finds or creates it. Repeating the request cannot duplicate it.
    return { ok: false, reason: networkFailure(cause), retry: true };
  }
  // A malformed 2xx means the CRM changed the contract. Retrying would produce the same result.
  if (conversationId === null) return { ok: false, reason: "http", status: 502, retry: false };

  try {
    const response = await safeFetch(
      crm(`/api/v1/conversations/${conversationId}/notes`),
      { method: "POST", headers: auth, body: JSON.stringify({ body: note.body.slice(0, DESKCOMM_NOTE_MAX) }) },
      { ...net, redirect: "error" },
    );
    if (response.ok) return { ok: true, status: response.status };
    // The token's rate limit refuses before the write, so retrying is safe.
    if (response.status === 429) return { ok: false, reason: "rate_limited", status: response.status, retry: true };
    // Any 5xx may follow a successful write. See the top of the file. Do not retry.
    if (response.status >= 500) return { ok: false, reason: "uncertain", status: response.status, retry: false };
    // The other cases are refusals before writing, such as validation, missing conversation, or
    // permission failures. Retrying would produce the same result.
    return { ok: false, reason: "http", status: response.status, retry: false };
  } catch (cause) {
    // The network guard rejected the address before sending. Nothing reached the CRM.
    if (cause instanceof UnsafeDestinationError) return { ok: false, reason: "unreachable", retry: true };
    // The note request may have arrived despite a timeout, dropped connection, or unreadable
    // response. Do not retry.
    return { ok: false, reason: "uncertain", retry: false };
  }
}
