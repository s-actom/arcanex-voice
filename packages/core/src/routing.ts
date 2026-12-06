import type { Db } from "./types";
import { withSystem } from "./with-org";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InboundRoute {
  organizationId: string;
  trunkId: string;
  /**
   * Line mode. The registration-based mode records where calls came from (`inbound-seen.ts` in the
   * voice process).
   */
  authMode: "register" | "ip";
  phoneNumberId: string | null;
  agentId: string | null;
}

/**
 * Routes an inbound call. The receiving trunk determines the organization. Look up the dialed
 * number in that organization only. Return `null` for a missing trunk. Return a route with null
 * `phoneNumberId` and `agentId` if the number cannot be determined, which tells the caller to
 * refuse the call. A trunk that sends "s" provides no dialed number and can route only if it has
 * exactly one number.
 */
export async function resolveInboundRoute(db: Db, trunkId: string, dialedE164: string | null): Promise<InboundRoute | null> {
  return withSystem(db, async (q) => {
    // A non-UUID would cause a database cast error. Routing treats it as missing.
    if (!UUID.test(trunkId)) return null;
    const trunk = await q.one<{ organization_id: string; auth_mode: "register" | "ip" }>("select organization_id, auth_mode from trunks where id = $1", [trunkId]);
    if (!trunk) return null;

    const numbers =
      dialedE164 === null
        ? // Limit 2 because the query only needs to distinguish one result from more than one.
          await q.many<{ id: string; agent_id: string | null }>(
            "select id, agent_id from phone_numbers where organization_id = $1 and trunk_id = $2 limit 2",
            [trunk.organization_id, trunkId],
          )
        : await q.many<{ id: string; agent_id: string | null }>(
            "select id, agent_id from phone_numbers where organization_id = $1 and e164 = $2",
            [trunk.organization_id, dialedE164],
          );
    const number = numbers.length === 1 ? numbers[0] : undefined;
    return { organizationId: trunk.organization_id, trunkId, authMode: trunk.auth_mode, phoneNumberId: number?.id ?? null, agentId: number?.agent_id ?? null };
  });
}

/**
 * Whether any organization requested WhatsApp calling. Voice checks at startup so it can already
 * listen for incoming calls on WaCalls. Returns only a boolean with no organization data.
 */
export async function whatsappCallsWanted(db: Db): Promise<boolean> {
  return withSystem(db, async (q) => (await q.one("select 1 as wanted from whatsapp_call_sessions where service_wanted limit 1")) !== null);
}
