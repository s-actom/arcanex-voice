import { endSupportAccess } from "@deskvoice/core";
import { handlePublic, notFound, requireSession } from "../../../../../../server/context";

/**
 * End support access for this session (section 3.6 of the R8 design). Record the end in both audit logs,
 * disable the support membership, and return the session to the account's organization. The cookie stays the
 * same and the page reloads. Outside a support session, return 404. This works even if the organization is
 * suspended because it may still need support.
 */
export const POST = handlePublic({}, async ({ request, deps }) => {
  const session = await requireSession(request, deps, { allowSuspended: true });
  if (!session.support || !session.supportAccessId) throw notFound();
  await endSupportAccess(deps.db, session.supportAccessId, deps.clock.now(), "ended");
  return null;
});
