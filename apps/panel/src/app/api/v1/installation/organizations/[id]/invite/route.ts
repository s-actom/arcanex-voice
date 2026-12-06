import { createFirstOwnerInvite } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, notFound } from "../../../../../../../server/context";
import { typedEmail } from "../../../../../../../server/shapes";
import { handleInstallation } from "../../../handle";

const body = z.object({ email: typedEmail.pipe(z.email()), name: z.string().trim().min(1).max(120) });

/**
 * Invite the first owner of an organization that has no members. The invitation uses the same Team flow and
 * acceptance page. Once the first owner joins, they invite others. The invitation stores its creator's
 * account and remains valid only while they are an installation admin. An existing account, including the
 * inviter, can accept using its current password.
 */
export const POST = handleInstallation({ support: false, body }, async ({ body, params, url, accountId, deps }) => {
  const result = await createFirstOwnerInvite(deps.db, accountId, params.id ?? "", body, deps.clock.now());
  if (!result.ok) {
    if (result.reason === "not_found") throw notFound();
    throw new ApiError(409, "organization_has_members", "This organization already has people. Its owner invites the others on the Team screen.");
  }
  // As on the Team page, use the public installation address or the address the person used to open the
  // panel.
  const origin = url.host === new URL(deps.publicUrl).host ? new URL(deps.publicUrl).origin : url.origin;
  return { link: `${origin}/invite/${result.token}` };
});
