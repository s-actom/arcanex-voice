import { accountOfMember, switchOrganization } from "@deskvoice/core";
import { z } from "zod";
import { handlePublic, notFound, requireSession } from "../../../../../server/context";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const body = z.object({ organizationId: z.string().max(100) });

/**
 * Move the session to another organization for the same account (`switchOrganization`). The cookie stays the
 * same and the page reloads. Unknown, inactive, or support memberships and malformed or nonexistent
 * organization IDs get the same response, 404.
 */
export const POST = handlePublic({ support: false, body }, async ({ request, body, deps }) => {
  const session = await requireSession(request, deps, { allowSuspended: true });
  if (!UUID.test(body.organizationId)) throw notFound();
  const accountId = await accountOfMember(deps.db, session.userId);
  if (!accountId || !(await switchOrganization(deps.db, session.id, accountId, body.organizationId))) throw notFound();
  return null;
});
