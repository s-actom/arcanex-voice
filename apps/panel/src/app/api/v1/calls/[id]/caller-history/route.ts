import { callerHistory } from "@deskvoice/core";
import { handle, notFound } from "../../../../../../server/context";

/**
 * The call page's "Este número" section shows previous calls from the same phone number and its open
 * follow-ups in this organization (`withOrg`, from the session). A call without a phone number returns
 * `phone: null` and the panel hides the section. The information is read-only and never reaches the agent.
 */
export const GET = handle({}, async ({ q, params }) => {
  const id = params.id ?? "";
  if (!(await q.one("select 1 from calls where id = $1", [id]))) throw notFound();
  const history = await callerHistory(q, id);
  return history ?? { phone: null, callCount: 0, simulatedCallCount: 0, calls: [], openFollowUpCount: 0, simulatedOpenFollowUpCount: 0, openFollowUps: [], noteCount: 0, simulatedNoteCount: 0, notes: [] };
});
