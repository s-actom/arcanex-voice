import { deleteCallerNote, recordOrgEvent } from "@deskvoice/core";
import { handle, notFound } from "../../../../../server/context";

/**
 * Delete an agent note using the "Apagar" button in "Este número" (slice 3b of the 13/11 design). Owners,
 * admins, and operators can delete a note because these are the people who see the block and may discover
 * incorrect personal data. The organization log records who deleted it. The event stores only the count and
 * must never retain the deleted text or phone number.
 */
export const DELETE = handle({}, async ({ q, session, deps, params }) => {
  if (!(await deleteCallerNote(q, params.id ?? ""))) throw notFound();
  await recordOrgEvent(q, "caller_notes_deleted", { notes: 1 }, deps.clock.now(), session.userId);
  return { notes: 1 };
});
