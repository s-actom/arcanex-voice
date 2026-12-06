import { SPOKEN_LANGUAGES, isKnownTimeZone, readOrganizationDefaults, setOrganizationDefaults } from "@deskvoice/core";
import { z } from "zod";
import { handleInstallation } from "../../handle";

/**
 * Default time zone and language for a new organization (section 3.5 of the R8 design, slice 8a), alongside
 * default limits (`installation/defaults/limits`). Installation admins only, outside support sessions. Each
 * new organization gets a copy, with the time zone in `outbound_policy.timezone` and language in
 * `organizations.language`, and later changes to the defaults leave it alone. `null` means an organization
 * is created as usual without defaults.
 */
export const GET = handleInstallation({ support: false }, async ({ deps }) => readOrganizationDefaults(deps.db));

// Use the outbound policy's time zone validator and the panel's language list (the same `check` as the
// column). Omit a field to keep its value or use `null` to clear the default. Reject unknown fields.
const body = z
  .object({
    timezone: z.string().refine(isKnownTimeZone, "unknown time zone").nullable().optional(),
    language: z.enum(SPOKEN_LANGUAGES).nullable().optional(),
  })
  .strict()
  .refine((change) => change.timezone !== undefined || change.language !== undefined, "timezone or language is required");

/** Save the default and one `installation_setting_changed` per changed field. */
export const PUT = handleInstallation({ support: false, body }, async ({ body, accountId, deps }) => setOrganizationDefaults(deps.db, body, accountId, deps.clock.now()));
