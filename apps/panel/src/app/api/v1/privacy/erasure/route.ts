import { eraseCaller, recordOrgEvent } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, handle } from "../../../../../server/context";
import { phone } from "../../../../../server/shapes";

// Omit a reason field. The receipt lives in append-only `organization_events`. Free text could contain a
// person's name or speech and could never be erased from it.
const body = z.object({ phone }).strict();

/**
 * Honor erasure for the UM data subject (`eraseCaller`). Remove speech and text about the person from
 * matching calls and set their phone number to null. Keep the service records and do-not-call list. Return
 * 409 while the number has an active call. Write a receipt in `organization_events` with the requester,
 * counts, and only the phone number's last four digits.
 */
export const POST = handle({ body, configure: true }, async ({ q, body, session, deps }) => {
  const now = deps.clock.now();
  const counts = await eraseCaller(q, { dir: deps.recordingsDir, phoneE164: body.phone, now });
  if (counts === "live_call") throw new ApiError(409, "caller_call_live", "There is a live call with this number. Wait for it to end and try again.");
  await recordOrgEvent(q, "caller_data_erased", { ...counts, phoneSuffix: body.phone.slice(-4) }, now, session.userId);
  return counts;
});
