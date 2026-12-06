import { accountOfMember, listMemberships } from "@deskvoice/core";
import { handlePublic, notFound, requireSession } from "../../../../../server/context";

/**
 * Return the organizations where the session's account has an active `member` membership and identify its
 * current organization. The header only shows the selector for multiple organizations. The
 * cross-organization lookup lives in `packages/core` (`listMemberships`), and this route only checks the
 * session. Avoid `handle` so an organization transaction is not held open during the system lookup. An
 * installation support session gets an empty list and exits through `auth/support/end`.
 */
export const GET = handlePublic({}, async ({ request, deps }) => {
  const session = await requireSession(request, deps, { allowSuspended: true });
  // A support session stays within the customer's organization. The selector lists no other organizations.
  if (session.support) return [];
  const accountId = await accountOfMember(deps.db, session.userId);
  if (!accountId) throw notFound();
  const memberships = await listMemberships(deps.db, accountId);
  return memberships.map((membership) => ({ ...membership, current: membership.organizationId === session.organizationId }));
});
