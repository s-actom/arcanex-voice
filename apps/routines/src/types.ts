import type { ClaimedTask, Clock, Db } from "@deskvoice/core";
import type { WhatsAppDeps } from "@deskvoice/tools";

/**
 * Inputs supplied to each routine. `fetch` , `lookup` , and `waha` can be injected so tests use no
 * network.
 */
export interface RoutineDeps extends WhatsAppDeps {
  db: Db;
  clock: Clock;
  /** Decifra os segredos de `settings`. */
  secretKey: Buffer;
  /** Recordings directory used for retention. Without it this job cannot delete recordings. */
  recordingsDir?: string;
}

export interface Routine {
  /** O `tasks.kind` que esta rotina executa. */
  kind: string;
  /** Throwing requeues the job up to its attempt limit. Replays must be safe. */
  run(task: ClaimedTask, deps: RoutineDeps): Promise<void>;
}
