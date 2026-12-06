import { CALL_BACK_TASK, CALL_BACKS_CHANNEL, withOrg } from "@deskvoice/core";
import { z } from "zod";
import type { Routine } from "../types";

const payloadSchema = z.object({ callBackId: z.uuid() });

/**
 * Runs at callback time (design 2026-11-16-follow-up-da-ligacao-que-caiu, section 3.6, step 2). The
 * task is created with the `call_backs` row and `runAt = due_at` . It checks that the row is still
 * `scheduled` and that the original call still exists and has not been erased at the data subject's
 * request. It moves the row to `due` and notifies the voice process on `call_backs` in the same
 * transaction. The database delivers the notification on commit. The voice process handles Asterisk
 * through `startOutboundCall` , which checks outbound policy at dial time. A replay has no effect
 * because only a `scheduled` row advances.
 */
const routine: Routine = {
  kind: CALL_BACK_TASK,
  async run(task, deps) {
    const { callBackId } = payloadSchema.parse(task.payload);
    await withOrg(deps.db, task.organizationId, async (q) => {
      const row = await q.one<{ status: string; origin_erased: boolean | null }>(
        `select b.status, c.erased_at is not null as origin_erased
           from call_backs b left join calls c on c.id = b.origin_call_id
          where b.id = $1 for update of b`,
        [callBackId],
      );
      if (row?.status !== "scheduled") return;
      if (row.origin_erased !== false) {
        await q.exec("update call_backs set status = 'cancelled' where id = $1", [callBackId]);
        return;
      }
      await q.exec("update call_backs set status = 'due' where id = $1", [callBackId]);
      await q.exec("select pg_notify($1, $2)", [CALL_BACKS_CHANNEL, callBackId]);
    });
  },
};

export default routine;
