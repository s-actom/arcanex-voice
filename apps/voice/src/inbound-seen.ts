import { inboundSeenOf, mergeInboundSeen, parseTrunkHost, storableJsonText, withOrg, type Clock, type Db } from "@deskvoice/core";
import type { AriClient } from "./ari";
import { messageOf, type Logger } from "./log";

/**
 * Parses the address Asterisk reports from `CHANNEL(pjsip,remote_addr)` (`203.0.113.9:5060`,
 * `[2001:db8::1]:5060`) into `parseTrunkHost` canonical form. This matches the address checked by
 * the inbound filter. Empty, hostname, range, or malformed input returns `null`.
 */
export function remoteAddressOf(value: string | null | undefined): string | null {
  if (!value || value.includes("/")) return null;
  const host = parseTrunkHost(value);
  if (host?.kind !== "address" || host.start !== host.end) return null;
  return host.match;
}

export const REMOTE_ADDR_VARIABLE = "CHANNEL(pjsip,remote_addr)";

/**
 * Records the origin address of a registration line call (B1, B2) for the Line screen. Catch ARI
 * and database errors and log `warn` so the call proceeds. Lock the line during the write to
 * preserve both increments from simultaneous calls.
 */
export async function recordInboundSeen(
  deps: { db: Db; ari: AriClient; clock: Clock; log: Logger },
  route: { organizationId: string; trunkId: string },
  channelId: string,
): Promise<void> {
  try {
    const address = remoteAddressOf(await deps.ari.getVariable(channelId, REMOTE_ADDR_VARIABLE));
    if (address === null) return;
    await withOrg(deps.db, route.organizationId, async (q) => {
      const row = await q.one<{ inbound_seen: unknown }>("select inbound_seen from trunks where id = $1 for no key update", [route.trunkId]);
      if (!row) return;
      const next = mergeInboundSeen(inboundSeenOf(row.inbound_seen), address, deps.clock.now());
      await q.exec("update trunks set inbound_seen = $2::jsonb where id = $1", [route.trunkId, storableJsonText(next)]);
    });
  } catch (error) {
    deps.log("warn", "could not record where an inbound call came from", { trunkId: route.trunkId, error: messageOf(error) });
  }
}
