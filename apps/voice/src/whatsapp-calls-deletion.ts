import { withSystem, type Db } from "@deskvoice/core";
import { messageOf, type Logger } from "./log";
import { WacallsError, isPaired, wacallsDeleteSession, wacallsListSessions, wacallsLogoutSession, wacallsSessionName, type WacallsOptions } from "./wacalls-client";

/**
 * WhatsApp call cleanup on organization deletion (R8 slice 9b2). Only the voice process has the
 * WaCalls token, so routines coordinate via the database. `executeOrganizationDeletion` waits while
 * a tombstoned organization's `whatsapp_call_sessions` row has a `wacalls_session_id`. Each minute
 * unpair such sessions and clear their rows. Without a tombstone, send no request to WaCalls.
 */
export const WHATSAPP_CALLS_UNPAIR_MS = 60_000;

// Select only organizations marked for deletion. Active organizations never enter this path.
const PENDING_SQL = `
  select s.organization_id as id
    from whatsapp_call_sessions s
    join organizations o on o.id = s.organization_id
   where o.deleting_at is not null and s.wacalls_session_id is not null
   order by s.organization_id`;

// The `update` checks the tombstone again so an organization left active after a manual SQL edit is
// untouched. Leave `service_wanted` for cascade deletion.
const CLEAR_SQL = `
  update whatsapp_call_sessions
     set wacalls_session_id = null, status = 'disconnected', failure = null, phone_e164 = null, connected_at = null, updated_at = $2
   where organization_id = $1
     and exists (select from organizations o where o.id = $1 and o.deleting_at is not null)`;

// Any organization in the installation, including one marked for deletion, wants WhatsApp calling.
const WANTED_SQL = "select 1 as wanted from whatsapp_call_sessions where service_wanted limit 1";

export interface UnpairDeps {
  db: Db;
  options: WacallsOptions;
  log: Logger;
  now: () => Date;
}

/**
 * Unpairs each tombstoned organization's `wacalls_session_id` and clears it only when WaCalls
 * confirms. `logout` first unlinks a paired device from the phone, then `delete` tolerates 404.
 * With no token, this process could not have created a session, so clear and log. If WaCalls is
 * down or times out, clear only when no organization wants the service (9b W1), since it will not
 * restart the session. Otherwise retry. Keep the row and retry for other service failures. One
 * organization's failure does not stop another. Never rejects.
 */
export async function unpairDeletingOrganizations({ db, options, log, now }: UnpairDeps): Promise<void> {
  let pending: string[];
  try {
    pending = (await withSystem(db, (q) => q.many<{ id: string }>(PENDING_SQL))).map((row) => row.id);
  } catch (error) {
    log("error", "could not list the organizations being deleted with WhatsApp calls", { error: messageOf(error) });
    return;
  }
  if (pending.length === 0) return;

  const clear = (organizationId: string): Promise<number> => withSystem(db, (q) => q.exec(CLEAR_SQL, [organizationId, now()]));

  if (!options.token) {
    for (const organizationId of pending) {
      try {
        await clear(organizationId);
        log("error", "organization being deleted had a WhatsApp calls session, but this voice process has no WaCalls token; cleared the row", { organizationId });
      } catch (error) {
        log("error", "could not clear the WhatsApp calls row of an organization being deleted", { organizationId, error: messageOf(error) });
      }
    }
    return;
  }

  // List once for all organizations. If WaCalls does not respond, each organization uses the same
  // failure result.
  const listed = wacallsListSessions(options);
  listed.catch(() => undefined);

  for (const organizationId of pending) {
    try {
      const name = wacallsSessionName(organizationId);
      for (const session of (await listed).filter((candidate) => candidate.name === name)) {
        // Log out first while paired so the phone unlinks the device.
        if (isPaired(session)) await wacallsLogoutSession(options, session.id);
        await wacallsDeleteSession(options, session.id);
      }
      await clear(organizationId);
      log("info", "unpaired the WhatsApp calls session of an organization being deleted", { organizationId });
    } catch (error) {
      if (error instanceof WacallsError && (error.code === "unreachable" || error.code === "timeout")) {
        const wanted = await withSystem(db, (q) => q.one(WANTED_SQL)).catch(() => "unknown" as const);
        if (wanted === null) {
          await clear(organizationId).catch((clearError: unknown) =>
            log("error", "could not clear the WhatsApp calls row of an organization being deleted", { organizationId, error: messageOf(clearError) }),
          );
          log("info", "WaCalls did not answer and no organization wants WhatsApp calls; cleared the row of the organization being deleted", { organizationId, code: error.code });
          continue;
        }
        log("error", "WaCalls did not answer while unpairing an organization being deleted; will try again", { organizationId, code: error.code });
        continue;
      }
      const code = error instanceof WacallsError ? error.code : undefined;
      log("error", "could not unpair the WhatsApp calls session of an organization being deleted; will try again", { organizationId, code, error: messageOf(error) });
    }
  }
}
