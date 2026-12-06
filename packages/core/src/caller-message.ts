import type { OrgQuery } from "./types";

/** Organization setting for the WhatsApp connector (`settings.key`). */
export const WHATSAPP_CONNECTOR_KEY = "whatsapp.connector";
/** Organization setting. `true` lets messages to the caller go out without human confirmation. */
export const TRUST_CALLER_ID_KEY = "whatsapp.trust_caller_id";

/**
 * Why a message to the caller cannot be sent: there is no connector or the organization does not
 * trust the caller number.
 */
export type CallerMessageBlock = "whatsapp_not_connected" | "caller_id_not_trusted";

/**
 * WhatsApp follow-up after a dropped call (2026-11-16-follow-up-da-ligacao-que-caiu design, section
 * 3.5) requires a connector and enabled `whatsapp.trust_caller_id` because nobody can confirm after
 * the call drops. Returns `null` when allowed, or the refusal reason. The agent route checks when
 * selecting the mode and review checks again before acting because the setting could have changed
 * since then. These two `settings` reads belong in core so review (`review_call`) does not have to
 * import the networking code in `@deskvoice/tools`.
 */
export async function callerMessageBlock(q: OrgQuery): Promise<CallerMessageBlock | null> {
  const rows = await q.many<{ key: string; value: unknown }>("select key, value from settings where organization_id = $1 and key = any($2::text[])", [
    q.organizationId,
    [WHATSAPP_CONNECTOR_KEY, TRUST_CALLER_ID_KEY],
  ]);
  const value = (key: string): unknown => rows.find((row) => row.key === key)?.value ?? null;
  if (value(WHATSAPP_CONNECTOR_KEY) === null) return "whatsapp_not_connected";
  if (value(TRUST_CALLER_ID_KEY) !== true) return "caller_id_not_trusted";
  return null;
}
