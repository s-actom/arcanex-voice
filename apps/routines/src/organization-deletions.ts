import { DEFAULT_RECORDINGS_DIR, endWhatsAppSessionUnlessUnused, executeOrganizationDeletion, withSystem, type Db } from "@deskvoice/core";
import { WahaError, wahaEndSession, wahaFromEnv, wahaSessionName } from "@deskvoice/tools/waha";
import type { Logger } from "./log";
import type { RoutineDeps } from "./types";

/**
 * Completes organization deletion (R8, slice 9b, designed in
 * docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md under "Fatia 9"). A
 * row in `tasks` would belong to the organization and disappear when its `delete` cascades. The
 * runner calls `run` at startup and on each pass. The `deleting_at` tombstone lets deletion resume
 * after a restart.
 */

/**
 * Delay before retrying a stalled deletion, for example after WAHA becomes unreachable or a
 * directory cannot be removed.
 */
export const DELETION_RETRY_MS = 60_000;

/**
 * Organizations marked for deletion, oldest first. This operation runs across organizations at the
 * installation level.
 */
export async function pendingOrganizationDeletions(db: Db): Promise<string[]> {
  const rows = await withSystem(db, (q) => q.many<{ id: string }>("select id from organizations where deleting_at is not null order by deleting_at, id"));
  return rows.map((row) => row.id);
}

export interface OrganizationDeletions {
  /**
   * Finishes pending deletions whose retry delay has expired. Returns the delay in milliseconds
   * until the next deferred deletion can be retried, or `undefined` if none remain.
   */
  run(): Promise<number | undefined>;
}

/**
 * WAHA did not respond because it was down or the request timed out. An error response (5xx, 401)
 * is a separate case.
 */
export const wahaUnreachable = (error: unknown): boolean => error instanceof WahaError && (error.code === "unreachable" || error.code === "timeout");

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A stalled deletion is retried only after `DELETION_RETRY_MS` , even if another task wakes the
 * runner earlier. This prevents a busy loop while WAHA is unavailable.
 */
export function createOrganizationDeletions(deps: RoutineDeps, log: Logger): OrganizationDeletions {
  const waitUntil = new Map<string, number>();
  const endWhatsAppSession = async (organizationId: string): Promise<void> => {
    const options = deps.waha ?? wahaFromEnv();
    // Without a key, this process has never used WAHA and has no session to remove.
    if (!options.apiKey) return;
    // If WAHA is unreachable and no organization needs the service, treat session removal as
    // complete (adjustment 1 of 9b).
    await endWhatsAppSessionUnlessUnused(deps.db, () => wahaEndSession(options, wahaSessionName(organizationId)), wahaUnreachable);
  };

  return {
    async run() {
      const pending = await pendingOrganizationDeletions(deps.db);
      for (const id of waitUntil.keys()) if (!pending.includes(id)) waitUntil.delete(id);
      let next: number | undefined;
      const later = (ms: number): void => {
        next = next === undefined ? ms : Math.min(next, ms);
      };
      for (const organizationId of pending) {
        const now = deps.clock.now().getTime();
        const until = waitUntil.get(organizationId);
        if (until !== undefined && until > now) {
          later(until - now);
          continue;
        }
        try {
          const result = await executeOrganizationDeletion(
            { db: deps.db, clock: deps.clock, recordingsDir: deps.recordingsDir ?? DEFAULT_RECORDINGS_DIR, endWhatsAppSession },
            organizationId,
          );
          if (result.status === "retry") {
            waitUntil.set(organizationId, now + DELETION_RETRY_MS);
            later(DELETION_RETRY_MS);
            log("error", "organization deletion stopped before the database; will try again", { organizationId, step: result.step, error: result.error });
            continue;
          }
          waitUntil.delete(organizationId);
          if (result.status === "deleted") log("info", "organization deleted", { organizationId, deletedAccounts: result.deletedAccounts });
        } catch (error) {
          waitUntil.set(organizationId, now + DELETION_RETRY_MS);
          later(DELETION_RETRY_MS);
          log("error", "organization deletion failed; will try again", { organizationId, error: messageOf(error) });
        }
      }
      return next;
    },
  };
}
