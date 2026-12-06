import { accountOfMember, isInstallationAdmin } from "@deskvoice/core";
import type { z, ZodType } from "zod";
import { ALL_ROLES, ApiError, failure, requireRole, requireSession, serverDeps, type RouteContext, type ServerDeps, type Session, type SupportOption } from "../../../../server/context";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InstallationArgs<B> {
  session: Session;
  /** Installation admin access belongs to the requesting account rather than its membership. */
  accountId: string;
  params: Record<string, string>;
  body: B;
  url: URL;
  deps: ServerDeps;
}

/**
 * Wrapper for installation-area routes (section 3.9 of the R8 design). Check the installation role
 * (`isInstallationAdmin`) first. Anyone without installation admin access gets 403 on every route before the
 * request input is read. This also applies when the session's organization is suspended (section 3.3) so an
 * admin can reactivate it. Installation support sessions first get 403 `support_session_forbidden` on every
 * route, including `GET` (section 3.6). The installation area acts through the account outside support. A
 * write route also declares `support: false` for the `fences/support-session-routes.ts` table to check.
 *
 * The wrapper does not open a transaction. The routes only call functions in `packages/core`, which open the
 * system role themselves, or `withOrg` in the target organization. The panel does not open the system role
 * here.
 */
export function handleInstallation<S extends ZodType = ZodType<undefined>>(
  options: { body?: S } & SupportOption,
  fn: (args: InstallationArgs<z.output<S>>) => Promise<unknown>,
): (request: Request, context: RouteContext) => Promise<Response> {
  return async (request, context) => {
    try {
      const deps = serverDeps();
      const session = await requireSession(request, deps, { allowSuspended: true });
      // A support session stays within the customer's organization and cannot access any installation
      // routes, including reads. End the support session before accessing the installation area.
      if (session.support) requireRole(session, ALL_ROLES, { support: false });
      const accountId = await accountOfMember(deps.db, session.userId);
      if (!accountId || !(await isInstallationAdmin(deps.db, accountId))) throw new ApiError(403, "forbidden", "Only who administers the installation can do this.");
      const params = (await context.params) ?? {};
      if (params.id !== undefined && !UUID.test(params.id)) throw new ApiError(404, "not_found", "Not found.");
      const body = await parseBody(request, options.body);
      return Response.json({ ok: true, data: (await fn({ session, accountId, params, body, url: new URL(request.url), deps })) ?? null });
    } catch (error) {
      return failure(error);
    }
  };
}

async function parseBody<S extends ZodType>(request: Request, schema: S | undefined): Promise<z.output<S>> {
  if (!schema) return undefined as z.output<S>;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new ApiError(400, "invalid_json", "The request body is not valid JSON.");
  }
  const parsed = await schema.safeParseAsync(raw);
  if (!parsed.success) throw new ApiError(400, "validation_error", parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
  return parsed.data;
}
