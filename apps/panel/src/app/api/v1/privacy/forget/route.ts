import { forgetCaller, recordOrgEvent } from "@deskvoice/core";
import { z } from "zod";
import { handle } from "../../../../../server/context";
import { phone } from "../../../../../server/shapes";

/**
 * "Esquecer este número" (section 2.3 of the 13/11 design, slice 3b) deletes agent notes and closed
 * follow-ups for this number in this organization. Keep open follow-ups, calls, and speech (`forgetCaller`).
 * Owners and admins only. As with caller-requested erasure, write `caller_notes_deleted` with the two counts
 * and only the last four digits. `organization_events` has no retention limit, so it must never hold the
 * forgotten phone number. Write the record even when nothing matched because the lookup itself accesses
 * personal data.
 */
export const POST = handle({ body: z.object({ phone }), configure: true }, async ({ q, body, session, deps }) => {
  const counts = await forgetCaller(q, body.phone);
  await recordOrgEvent(q, "caller_notes_deleted", { ...counts, phoneSuffix: body.phone.slice(-4) }, deps.clock.now(), session.userId);
  return { phone: body.phone, ...counts };
});
