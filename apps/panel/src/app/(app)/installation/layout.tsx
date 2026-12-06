import { accountOfMember, isInstallationAdmin } from "@deskvoice/core";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { SESSION_COOKIE, findSession, serverDeps } from "../../../server/context";
import { InstallationNav } from "./nav";

/**
 * Installation area (section 5, slice 2 of the R8 design). Users without installation admin access see no
 * menu entry and receive "não encontrado" at the direct address. API routes check access again through 403.
 */
export default async function InstallationLayout({ children }: { children: ReactNode }) {
  const deps = serverDeps();
  const session = await findSession(deps, (await cookies()).get(SESSION_COOKIE)?.value);
  const accountId = session ? await accountOfMember(deps.db, session.userId) : null;
  if (!accountId || !(await isInstallationAdmin(deps.db, accountId))) notFound();
  return (
    <>
      <InstallationNav />
      {children}
    </>
  );
}
