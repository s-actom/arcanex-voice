import { findInviteByToken } from "@deskvoice/core";
import { handlePublic } from "../../../../../server/context";
import { INVALID_INVITE, guardInviteAttempt } from "../../../../../server/invite-guard";

// Public route because anyone opening the link is still signed out. Unknown, expired, accepted, and revoked
// invitations return the same response. Valid invitations also look the same for every email. The panel
// resolves the case only when the invitation is accepted and a password has been submitted.
export const GET = handlePublic({}, async ({ request, params, deps }) => {
  const forgive = guardInviteAttempt(request, deps);
  const invite = await findInviteByToken(deps.db, params.token ?? "", deps.clock.now());
  if (!invite) throw INVALID_INVITE();
  forgive();
  return { organizationName: invite.organizationName, email: invite.email, name: invite.name, role: invite.role };
});
