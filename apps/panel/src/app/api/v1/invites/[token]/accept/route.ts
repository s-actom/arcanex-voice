import { acceptInvite, findInviteByToken, hashPassword, withOrg, type AcceptInviteResult } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, Reply, createSession, handlePublic, sessionCookie } from "../../../../../../server/context";
import { INVALID_INVITE, guardInviteAttempt } from "../../../../../../server/invite-guard";
import { decoyHash, reservePasswordAttempt } from "../../../../../../server/login-limit";
import { newPassword } from "../../../../../../server/shapes";

// Use the new password for a new account or the current password for an existing account. An existing
// password may predate the current rule. Resolve which case applies before running new passwords through
// `newPassword`.
const body = z.object({ name: z.string().trim().min(1).max(120), password: z.string().min(1).max(1000) });

// Until the invitation is accepted, password rejection uses the same code, text, and sign-in attempt count
// for every email.
const REFUSED_PASSWORD = (): ApiError =>
  new ApiError(401, "invite_password_refused", "If this e-mail already has an account, enter its password. If not, choose a new password with at least 10 characters.");

const REFUSALS: Record<Exclude<AcceptInviteResult, { ok: true }>["reason"], () => ApiError> = {
  invalid: INVALID_INVITE,
  // Use the same refusal if an account for the email appeared or disappeared between invitation lookup and
  // acceptance.
  existing_account: REFUSED_PASSWORD,
  no_account: REFUSED_PASSWORD,
  invalid_credentials: REFUSED_PASSWORD,
  already_member: () => new ApiError(409, "already_member", "This account is already in this organization. If it was disabled, an owner or admin can enable it on the Team screen."),
};

export const POST = handlePublic({ support: false, body }, async ({ request, params, body, deps }) => {
  const forgive = guardInviteAttempt(request, deps);
  const now = deps.clock.now();
  const token = params.token ?? "";
  // Validate the token before computing or checking the password hash. Hashing is deliberately expensive and
  // invalid tokens should not trigger that work.
  const invite = await findInviteByToken(deps.db, token, now);
  if (!invite) throw INVALID_INVITE();

  // Reserve one password attempt for the email before learning whether the account exists. Use the same keys
  // and limits as sign-in. A refusal counts toward sign-in for that email, and an exhausted allowance also
  // blocks this route.
  const attempt = reservePasswordAttempt(invite.email, request, deps);
  let accepted: AcceptInviteResult;
  try {
    if (invite.existingAccount) {
      accepted = await acceptInvite(deps.db, token, { account: "existing", name: body.name, password: body.password, verify: deps.verifyPassword }, now);
    } else {
      const password = newPassword.safeParse(body.password);
      if (password.success) {
        accepted = await acceptInvite(deps.db, token, { account: "new", name: body.name, passwordHash: await hashPassword(password.data) }, now);
      } else {
        // Rejecting an invalid new password incurs the same password hashing work as checking an existing
        // account.
        await deps.verifyPassword(body.password, await decoyHash());
        accepted = { ok: false, reason: "invalid_credentials" };
      }
    }
  } catch (error) {
    attempt.release();
    throw error;
  }
  if (accepted.ok || accepted.reason === "already_member") attempt.succeeded();
  // The invitation became invalid during processing before the password attempt counted.
  else if (accepted.reason === "invalid") attempt.release();
  if (!accepted.ok) throw REFUSALS[accepted.reason]();
  forgive();

  const sessionToken = await withOrg(deps.db, accepted.organizationId, (q) => createSession(q, { id: accepted.userId, organizationId: accepted.organizationId }, now));
  return new Reply({ name: body.name, email: invite.email, role: invite.role }, { "set-cookie": sessionCookie(sessionToken, deps) });
});
