import { withOrg } from "@deskvoice/core";
import { z } from "zod";
import type { Routine } from "../types";

const payloadSchema = z.object({ approvalId: z.uuid() });

/**
 * Expires ONE approval at its deadline. Creation queues the task at `runAt = expires_at` . It
 * covers a call that drops before the tool itself can expire the approval. Only `pending` requests
 * are affected, and a rerun changes nothing.
 */
const routine: Routine = {
  kind: "expire_approval",
  async run(task, deps) {
    const { approvalId } = payloadSchema.parse(task.payload);
    const now = deps.clock.now();
    await withOrg(deps.db, task.organizationId, (q) =>
      q.exec("update approvals set status = 'expired', decided_at = $2 where id = $1 and status = 'pending' and expires_at <= $2", [approvalId, now]),
    );
  },
};

export default routine;
