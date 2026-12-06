import { findLoginAccount, withOrg } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, Reply, createSession, handlePublic, sessionCookie } from "../../../../../server/context";
import { decoyHash, reservePasswordAttempt } from "../../../../../server/login-limit";
import { typedEmail } from "../../../../../server/shapes";

// Validation rejects an email containing `U+0000` (`typedEmail`). For other emails, the limit follows the
// same normalization as the database (`server/login-limit.ts`).
const email = typedEmail.pipe(z.string().min(3));
const body = z.object({ email, password: z.string().min(1).max(1000) });

export const POST = handlePublic({ body }, async ({ request, body, deps }) => {
  const now = deps.clock.now();
  // Limits and keys live in `server/login-limit.ts`, which also handles invitation acceptance with an
  // existing account.
  const attempt = reservePasswordAttempt(body.email, request, deps);

  // Look up the account by email and use its organization (packages/core/src/accounts.ts).
  const account = await findLoginAccount(deps.db, body.email);
  // With no account, check the password against the dummy hash (`server/login-limit.ts`).
  const valid = await deps.verifyPassword(body.password, account?.passwordHash ?? (await decoyHash()));
  // An account without active membership gets the same password check and incorrect-password response.
  // Response timing and text conceal whether the account exists.
  const user = account?.member;
  if (!user || !valid) {
    // Keep the reservation so it counts the failure. Use the same error message for the email and password.
    throw new ApiError(401, "invalid_credentials", "E-mail or password is incorrect.");
  }
  // On successful sign-in, reset the pair and email counters and refund this request's attempt to IP.
  attempt.succeeded();

  const token = await withOrg(deps.db, user.organizationId, (q) => createSession(q, user, now));
  return new Reply({ name: user.name, email: body.email, role: user.role }, { "set-cookie": sessionCookie(token, deps) });
});
