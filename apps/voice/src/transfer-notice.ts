import { lockCall, type Clock, type OrgQuery } from "@deskvoice/core";
import { panelNotice } from "./panel-notice";

/** `DIALSTATUS` for a caller who abandoned a transfer during ringing. */
export const CALLER_HANGUP = "CALLER_HANGUP";

/**
 * An unfinished transfer leaves the caller without a person. Send a notice so the dashboard and
 * reporting capture the actual outcome. The callback briefing comes from the tool's
 * `transfer_started` event.
 */
export async function noticeUnansweredTransfer(
  q: OrgQuery,
  call: { callId: string; transferTo?: string },
  dialStatus: string,
  clock: Clock,
  /** The call returned to the agent and ended without someone taking the next step. */
  returned = false,
): Promise<void> {
  // A call with `ended_at` may already have been erased. The locked row makes the briefing use only
  // remaining data, without phone, reason, or summary, or makes erasure wait and include this
  // notice.
  await lockCall(q, call.callId);
  // Preserve the end reason when the caller abandoned ringing. After a return, the return segment
  // outcome supplies the end reason.
  if (dialStatus !== CALLER_HANGUP && !returned) await q.exec("update calls set end_reason = 'transfer_unanswered' where id = $1", [call.callId]);

  const briefing = await q.one<{ from_e164: string | null; reason: string | null; summary: string | null }>(
    `select c.from_e164, e.payload->>'reason' as reason, e.payload->>'summary' as summary
       from calls c
       left join lateral (
         select payload from call_events where call_id = c.id and kind = 'transfer_started' order by id desc limit 1
       ) e on true
      where c.id = $1`,
    [call.callId],
  );
  const lines = [
    dialStatus === CALLER_HANGUP
      ? `The caller hung up before the transfer to ${call.transferTo} completed.`
      : `No one answered the transfer to ${call.transferTo} (${dialStatus}).`,
  ];
  if (returned) lines.push("The call returned to the agent, which left no message or follow-up task.");
  if (briefing?.from_e164) lines.push(`Caller: ${briefing.from_e164}.`);
  if (briefing?.reason) lines.push(`Reason: ${briefing.reason}`);
  if (briefing?.summary) lines.push(`What was agreed: ${briefing.summary}`);
  lines.push("The caller is still waiting for an answer. Call them back.");
  await panelNotice(q, clock, call.callId, lines.join("\n"));
}
