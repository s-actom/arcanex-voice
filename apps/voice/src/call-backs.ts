import {
  CALL_BACK_COLUMNS,
  CALL_BACK_EXPIRE_AFTER_MINUTES,
  CALL_BACKS_CHANNEL,
  dueCallBacks,
  enqueueTask,
  isCallBackRefusalCode,
  listen,
  settleCallBack,
  withOrg,
  type CallBackRow,
} from "@deskvoice/core";
import { messageOf } from "./log";
import { startOutboundCall, type OutboundDeps } from "./outbound";
import { realSchedule, type Schedule } from "./transport";

/**
 * Voice-side callback (design 2026-11-16-follow-up-da-ligacao-que-caiu, section 3.6, steps 3 and
 * 4). The `call_back` routine moves the row to `due` and notifies `call_backs`. Claim it with
 * `for update skip locked` so two voice processes cannot dial it. Use only `startOutboundCall`,
 * which calls `checkOutboundAllowed` in the same transaction as the call creation. Policy is
 * checked at dial time. On startup and listener reconnect, scan for `due` rows missed while the
 * process was down. A row more than 1 hour overdue (`CALL_BACK_EXPIRE_AFTER_MINUTES`) becomes
 * `expired` without dialing.
 */

export interface CallBacks {
  /** Scans current `due` rows. Resolves after this scan and any scan it requested. */
  sweep(): Promise<void>;
  close(): Promise<void>;
}

const RELISTEN_MS = 1000;
const MINUTE_MS = 60 * 1000;
const SWEEP_BATCH = 50;

/**
 * Claims and settles ONE `due` row under its organization. If already claimed or no longer due, do
 * nothing.
 */
export async function placeCallBack(deps: OutboundDeps, organizationId: string, callBackId: string): Promise<void> {
  const { db, clock, log } = deps;
  await withOrg(db, organizationId, async (q) => {
    // Hold the row lock until completion. Other voice processes skip it and callback review waits.
    const row = await q.one<CallBackRow>(`select ${CALL_BACK_COLUMNS} from call_backs where id = $1 and status = 'due' for update skip locked`, [callBackId]);
    if (!row) return;
    const now = clock.now();

    if (row.due_at.getTime() < now.getTime() - CALL_BACK_EXPIRE_AFTER_MINUTES * MINUTE_MS) {
      await q.exec("update call_backs set status = 'expired' where id = $1", [row.id]);
      await settleCallBack(q, row, { action: "call_back_expired" }, now);
      return;
    }
    if (row.to_e164 === null || row.agent_id === null) {
      // Handles a number erased at the data subject's request (which cancels the callback) or a
      // deleted agent.
      if (row.to_e164 === null) await q.exec("update call_backs set status = 'cancelled' where id = $1", [row.id]);
      else {
        await q.exec("update call_backs set status = 'refused', refusal_code = 'agent_not_found' where id = $1", [row.id]);
        await settleCallBack(q, row, { action: "call_back_refused", refusalCode: "agent_not_found" }, now);
      }
      return;
    }

    // Each attempt creates at most one call with `call_back_of`. If enough calls already exist for
    // this attempt, the previous process died after dialing. Do not retry the dial. The call's
    // review settles the result.
    const before = await q.many<{ id: string }>("select id from calls where call_back_of = $1 order by started_at, id", [row.origin_call_id]);
    if (before.length >= row.attempt) {
      const last = before[before.length - 1]?.id ?? null;
      await q.exec("update call_backs set status = 'placed', result_call_id = $2 where id = $1", [row.id, last]);
      if (last) await enqueueTask(q, { kind: "review_call", payload: {}, callId: last, runAt: now });
      return;
    }

    const result = await startOutboundCall(deps, { organizationId, agentId: row.agent_id, toE164: row.to_e164, callBackOf: row.origin_call_id });
    const known = new Set(before.map((call) => call.id));
    const created = (await q.many<{ id: string }>("select id from calls where call_back_of = $1 order by started_at, id", [row.origin_call_id])).find((call) => !known.has(call.id))?.id;

    if ("callId" in result) {
      await q.exec("update call_backs set status = 'placed', result_call_id = $2 where id = $1", [row.id, result.callId]);
      await settleCallBack(q, row, { action: "call_back_placed", callId: result.callId }, clock.now());
      return;
    }
    // Outbound policy refusal already writes a `refused` call and `call_refused`. A pre-call
    // rejection or an originate failure is recorded here with its code.
    const refusalCode = isCallBackRefusalCode(result.code) ? result.code : "originate_failed";
    if (!isCallBackRefusalCode(result.code)) log("error", "unexpected refusal code from the outbound call", { callBackId: row.id, code: result.code });
    await q.exec("update call_backs set status = 'refused', refusal_code = $2, result_call_id = $3 where id = $1", [row.id, refusalCode, created ?? null]);
    await settleCallBack(q, row, { action: "call_back_refused", refusalCode, ...(created !== undefined && { callId: created }) }, clock.now());
  });
}

/**
 * Listen on `call_backs` and scan `due` rows at startup, on notifications, and on reconnect. A
 * notification may have been missed while the listener was down. Allow one scan at a time per
 * process.
 */
export async function startCallBacks(deps: OutboundDeps & { schedule?: Schedule }): Promise<CallBacks> {
  const schedule = deps.schedule ?? realSchedule;
  const { db, log } = deps;
  let closed = false;
  let stop: (() => Promise<void>) | undefined;
  let cancelRelisten: (() => void) | undefined;
  let running: Promise<void> | undefined;
  let again = false;

  async function sweepOnce(): Promise<void> {
    for (const row of await dueCallBacks(db, SWEEP_BATCH)) {
      if (closed) return;
      try {
        await placeCallBack(deps, row.organizationId, row.id);
      } catch (error) {
        // Rollback leaves the row `due`; the next scan retries until expiry.
        log("error", "could not place the call-back", { callBackId: row.id, error: messageOf(error) });
      }
    }
  }

  function sweep(): Promise<void> {
    if (closed) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await sweepOnce();
        } while (again && !closed);
      } catch (error) {
        log("error", "could not sweep the call-backs", { error: messageOf(error) });
      } finally {
        running = undefined;
      }
    })();
    return running;
  }

  async function open(): Promise<void> {
    stop = await listen(
      db,
      CALL_BACKS_CHANNEL,
      () => void sweep(),
      (error) => {
        log("error", "call-backs listener lost; reopening", { error: error.message });
        stop = undefined;
        reopen();
      },
    );
    void sweep();
  }

  function reopen(): void {
    if (closed) return;
    cancelRelisten = schedule(() => {
      open().catch((error: unknown) => {
        log("error", "could not reopen the call-backs listener; will retry", { error: messageOf(error) });
        reopen();
      });
    }, RELISTEN_MS);
  }

  await open();

  return {
    sweep,
    async close() {
      closed = true;
      cancelRelisten?.();
      await stop?.();
      await running;
    },
  };
}
