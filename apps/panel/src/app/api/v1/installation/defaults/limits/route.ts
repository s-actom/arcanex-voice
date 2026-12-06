import { readDefaultLimits, setDefaultLimits } from "@deskvoice/core";
import { limitsBody } from "../../../../../../server/limits";
import { handleInstallation } from "../../handle";

/**
 * Default limits for a new organization (section 3.5 of the R8 design, slice 7d). Installation admins only,
 * outside support sessions. They apply only to organizations created from now on. Each new organization gets
 * a copy, and later changes to the defaults leave it alone. With no saved defaults, there are no limits and
 * outbound calls are locked.
 */
export const GET = handleInstallation({ support: false }, async ({ deps }) => readDefaultLimits(deps.db));

/** Save the default under the same rules as the organization's limits `PUT` and record `installation_setting_changed`. */
export const PUT = handleInstallation({ support: false, body: limitsBody }, async ({ body, accountId, deps }) => setDefaultLimits(deps.db, body, accountId, deps.clock.now()));
