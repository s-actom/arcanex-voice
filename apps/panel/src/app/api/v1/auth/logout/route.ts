import { hashToken, signOut } from "@deskvoice/core";
import { Reply, SESSION_COOKIE, handlePublic, readCookie, sessionCookie } from "../../../../../server/context";

/**
 * Sign-out works even after the session expires. Delete the session referenced by the cookie in any state
 * and always clear the cookie, even if it is missing or the token is unknown. Signing out of an installation
 * support session ends access immediately (section 3.6 of the R8 design) and records the end in both audit
 * logs.
 */
export const POST = handlePublic({}, async ({ request, deps }) => {
  const token = readCookie(request, SESSION_COOKIE);
  if (token) await signOut(deps.db, hashToken(token), deps.clock.now());
  return new Reply(null, { "set-cookie": sessionCookie("", deps) });
});
