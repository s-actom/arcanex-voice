import { accountOfMember, isInstallationAdmin } from "@deskvoice/core";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, findSession, serverDeps } from "../../../../server/context";

/**
 * Legacy update address (settings hub part 8). The page now lives in the installation area. Installation
 * administrators go there, and other users or unsigned sessions go to Settings. Use the same check as the
 * installation layout to avoid disagreement or redirect loops.
 */
export default async function SystemSettings() {
  const deps = serverDeps();
  const session = await findSession(deps, (await cookies()).get(SESSION_COOKIE)?.value);
  const accountId = session ? await accountOfMember(deps.db, session.userId) : null;
  redirect(accountId && (await isInstallationAdmin(deps.db, accountId)) ? "/installation/update" : "/settings");
}
