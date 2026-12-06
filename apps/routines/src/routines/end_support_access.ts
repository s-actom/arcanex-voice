import { END_SUPPORT_ACCESS_TASK, endSupportAccess } from "@deskvoice/core";
import { z } from "zod";
import type { Routine } from "../types";

const payloadSchema = z.object({ supportAccessId: z.uuid() });

/**
 * Expires ONE installation support session at its deadline (R8 design, section 3.6). It queues the
 * task with the grant using `runAt = expires_at` , following `expire_approval` , so access expires
 * even if the session makes no further request. An already ended or request-expired session records
 * nothing again.
 */
const routine: Routine = {
  kind: END_SUPPORT_ACCESS_TASK,
  async run(task, deps) {
    const { supportAccessId } = payloadSchema.parse(task.payload);
    await endSupportAccess(deps.db, supportAccessId, deps.clock.now(), "expired");
  },
};

export default routine;
