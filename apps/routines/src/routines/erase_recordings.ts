import { ERASE_RECORDINGS_TASK, removeErasedRecordings } from "@deskvoice/core";
import type { Routine } from "../types";

/**
 * Deletes recordings from calls erased at the data subject's request. Erasure queues the task in
 * its own transaction, so the job exists only after commit. If a file cannot be removed, include it
 * in the organization's `caller_recordings_erased` event and fail the task so the queue retries. A
 * new request also schedules another pass.
 */
const routine: Routine = {
  kind: ERASE_RECORDINGS_TASK,
  async run(task, deps) {
    if (!deps.recordingsDir) throw new Error("erase_recordings needs RECORDINGS_DIR: the recordings of erased calls were not removed");
    const result = await removeErasedRecordings(deps.db, { dir: deps.recordingsDir, organizationId: task.organizationId, now: deps.clock.now() });
    if (result.left > 0) throw new Error(`${result.left} recording(s) of erased calls were not removed: ${result.errors.join("; ")}`);
  },
};

export default routine;
