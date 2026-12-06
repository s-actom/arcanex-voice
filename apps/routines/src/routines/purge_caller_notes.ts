import { PURGE_CALLER_NOTES_TASK, callerNotesRetention, purgeCallerNotes, recordOrgEvent, scheduleCallerNotesPurge, withOrg } from "@deskvoice/core";
import type { Routine } from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Applies memory retention for ONE organization (decision 2A, record 0020). It deletes agent notes
 * older than the shorter of memory retention (90 days by default) and transcript retention when
 * configured, then counts them in `caller_notes_purged` . The daily job reschedules itself in the
 * queue (`run_at`). The first note (`saveCallerNote`) or a retention setting change starts the
 * chain, and the chain stops once no notes remain.
 */
const routine: Routine = {
  kind: PURGE_CALLER_NOTES_TASK,
  async run(task, deps) {
    const now = deps.clock.now();
    // Queues the next pass before purging in a separate transaction, so tomorrow's purge stays
    // scheduled even if today's exhausts its retries. Queue it only when some notes will survive
    // this purge.
    const days = await withOrg(deps.db, task.organizationId, async (q) => {
      const { effective } = await callerNotesRetention(q);
      const before = new Date(now.getTime() - effective * DAY_MS);
      const survivor = await q.one("select 1 from caller_notes where created_at >= $1 limit 1", [before]);
      if (survivor) await scheduleCallerNotesPurge(q, new Date(now.getTime() + DAY_MS));
      return effective;
    });

    const before = new Date(now.getTime() - days * DAY_MS);
    await withOrg(deps.db, task.organizationId, async (q) => {
      const count = await purgeCallerNotes(q, before);
      // A pass with nothing to erase emits no event. The event accounts for what was deleted.
      if (count > 0) await recordOrgEvent(q, "caller_notes_purged", { count, retentionDays: days, before: before.toISOString() }, now);
    });
  },
};

export default routine;
