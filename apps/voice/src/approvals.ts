import { listen, type ApprovalOutcome, type ApprovalStatus, type Db } from "@deskvoice/core";
import { messageOf, silentLogger, type Logger } from "./log";
import { realSchedule, type Schedule } from "./transport";

export interface ApprovalWaiter {
  /**
   * Resolves when approval leaves `pending` or expires (`expired`). `check` reads current state in
   * the call's organization. Rejects if `signal` aborts when the call ends.
   */
  wait(approvalId: string, timeoutMs: number, check: () => Promise<ApprovalStatus | null>, signal?: AbortSignal): Promise<ApprovalOutcome>;
  close(): Promise<void>;
}

const RELISTEN_MS = 1000;

/**
 * Share one `approvals` listener across calls. Each listener holds a database connection, so
 * per-call listeners could exhaust the pool.
 */
export async function createApprovalWaiter(db: Db, options: { schedule?: Schedule; log?: Logger } = {}): Promise<ApprovalWaiter> {
  const schedule = options.schedule ?? realSchedule;
  const log = options.log ?? silentLogger;
  const waiting = new Map<string, Set<() => void>>();
  let closed = false;
  let stop: (() => Promise<void>) | undefined;
  let cancelRelisten: (() => void) | undefined;

  const wake = (approvalId: string): void => {
    for (const recheck of waiting.get(approvalId) ?? []) recheck();
  };

  async function open(): Promise<void> {
    stop = await listen(db, "approvals", wake, (error) => {
      // If the listener drops during a database restart, pending approvals still have deadlines.
      // Reconnect and recheck all waiters because a decision may have arrived in the gap.
      log("error", "approvals listener lost; reopening", { error: error.message });
      stop = undefined;
      reopen();
    });
    for (const approvalId of waiting.keys()) wake(approvalId);
  }

  function reopen(): void {
    if (closed) return;
    cancelRelisten = schedule(() => {
      open().catch((error: unknown) => {
        log("error", "could not reopen the approvals listener; will retry", { error: messageOf(error) });
        reopen();
      });
    }, RELISTEN_MS);
  }

  await open();

  return {
    wait(approvalId, timeoutMs, check, signal) {
      return new Promise<ApprovalOutcome>((resolve, reject) => {
        let settled = false;
        const settle = (finish: () => void): void => {
          if (settled) return;
          settled = true;
          cancelTimeout();
          signal?.removeEventListener("abort", onAbort);
          const set = waiting.get(approvalId);
          set?.delete(recheck);
          if (set?.size === 0) waiting.delete(approvalId);
          finish();
        };
        const recheck = (): void => {
          check().then(
            (status) => {
              if (status !== null && status !== "pending") settle(() => resolve(status));
            },
            // A failed read does not decide the approval. Wait for another notification or expiry.
            (error: unknown) => log("error", "could not read the approval status", { approvalId, error: messageOf(error) }),
          );
        };
        const onAbort = (): void => settle(() => reject(signal?.reason instanceof Error ? signal.reason : new Error("Approval wait aborted")));
        const cancelTimeout = schedule(() => settle(() => resolve("expired")), timeoutMs);

        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort);
        const set = waiting.get(approvalId) ?? new Set();
        set.add(recheck);
        waiting.set(approvalId, set);
        // A decision made before the wait starts may already have sent its notification.
        recheck();
      });
    },
    async close() {
      closed = true;
      cancelRelisten?.();
      await stop?.();
    },
  };
}
