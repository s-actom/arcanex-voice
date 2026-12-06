import { reactivateOrganization, suspendOrganization, suspensionPreview } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, notFound } from "../../../../../../../server/context";
import { handleInstallation } from "../../../handle";

/**
 * Suspend or reactivate an organization (section 3.3 of the R8 design, slice 4b). Only installation admins
 * (`handleInstallation`) can do this. It still works when the session's organization is suspended so an
 * admin can reactivate it.
 */

/** Before suspension, the confirmation shows how many tasks would be canceled now. */
export const GET = handleInstallation({}, async ({ params, deps }) => {
  const preview = await suspensionPreview(deps.db, params.id ?? "");
  if (!preview) throw notFound();
  return preview;
});

// `suspendOrganization` validates reason length (10 to 500) with its own response. Here, apply only a cap no
// panel request reaches.
const body = z.object({ reason: z.string().max(5000) });

const SUSPEND_REFUSALS = {
  invalid_reason: [400, "invalid_suspension_reason", "The reason must have 10 to 500 characters."],
  own_organization: [409, "suspend_own_organization", "You are in this organization now. Switch to another one before suspending it."],
  already_suspended: [409, "organization_already_suspended", "This organization is already suspended."],
  last_active_organization: [409, "last_active_organization", "This is the last active organization of the installation."],
} as const;

/** Suspend by marking the organization, canceling eligible tasks, and writing both audit logs in one transaction. */
export const POST = handleInstallation({ support: false, body }, async ({ body, params, accountId, session, deps }) => {
  const result = await suspendOrganization(deps.db, { organizationId: params.id ?? "", actorAccountId: accountId, sessionOrganizationId: session.organizationId, reason: body.reason }, deps.clock.now());
  if (result.ok) return result;
  if (result.reason === "not_found") throw notFound();
  const [status, code, message] = SUSPEND_REFUSALS[result.reason];
  throw new ApiError(status, code, message);
});

/** Reactivate the organization. Tasks canceled during suspension stay canceled, and tasks queued while it was suspended are canceled now. */
export const DELETE = handleInstallation({ support: false }, async ({ params, accountId, deps }) => {
  const result = await reactivateOrganization(deps.db, { organizationId: params.id ?? "", actorAccountId: accountId }, deps.clock.now());
  if (result.ok) return result;
  if (result.reason === "not_found") throw notFound();
  throw new ApiError(409, "organization_not_suspended", "This organization is not suspended.");
});
