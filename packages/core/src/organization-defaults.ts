import { DEFAULT_LANGUAGE_KEY, DEFAULT_TIMEZONE_KEY, recordInstallationEvent } from "./installation";
import { SPOKEN_LANGUAGES, type SpokenLanguage } from "./spoken-language";
import type { Db, OrgQuery } from "./types";
import { withSystem } from "./with-org";

/**
 * Default time zone for new organizations (R8 design, section 3.5, slice 8a). Like `defaultLimits`
 * in `limits.ts`, it is copied when the organization is created. `addOrganization` writes it to
 * `outbound_policy.timezone`, which controls the outbound calling window and the billing month
 * used by `costTotal`. Existing organizations do not read `defaults.timezone`.
 *
 * Language follows the same rule. `addOrganization` copies `defaults.language` to
 * `organizations.language`. The dashboard uses that column as `proposedLanguage` for new agent
 * and menu forms. Existing organizations do not read `defaults.language`.
 */

/**
 * An IANA time zone that Node recognizes. Both `PUT /outbound-policy` and the default for new
 * organizations use this validator.
 */
export function isKnownTimeZone(zone: unknown): zone is string {
  return typeof zone === "string" && Intl.supportedValuesOf("timeZone").includes(zone);
}

/** Defaults other than limits that installation administrators can view and edit. */
export interface OrganizationDefaults {
  /** `null` uses the column default, `America/Sao_Paulo`, for new organizations. */
  timezone: string | null;
  /** `null` means no override is stored. New organizations use English. */
  language: SpokenLanguage | null;
}

/** One of `SPOKEN_LANGUAGES`, as enforced by the `organizations.language` check constraint. */
export function isOrganizationLanguage(language: unknown): language is SpokenLanguage {
  return typeof language === "string" && (SPOKEN_LANGUAGES as readonly string[]).includes(language);
}

/**
 * The default time zone for new organizations, or `null` if missing or unrecognized.
 * Pass a query from `withSystem`.
 */
export async function defaultTimezone(q: OrgQuery): Promise<string | null> {
  const row = await q.one<{ value: unknown }>("select value from installation_settings where key = $1", [DEFAULT_TIMEZONE_KEY]);
  return row && isKnownTimeZone(row.value) ? row.value : null;
}

/** Read the new-organization defaults as the system role for the installation settings route. */
export function readOrganizationDefaults(db: Db): Promise<OrganizationDefaults> {
  return withSystem(db, async (q) => ({ timezone: await defaultTimezone(q), language: await defaultLanguage(q) }));
}

/**
 * The default language for new organizations, or `null` if missing or unsupported.
 * Pass a query from `withSystem`.
 */
export async function defaultLanguage(q: OrgQuery): Promise<SpokenLanguage | null> {
  const row = await q.one<{ value: unknown }>("select value from installation_settings where key = $1", [DEFAULT_LANGUAGE_KEY]);
  return row && isOrganizationLanguage(row.value) ? row.value : null;
}

/** Serialize default changes so concurrent writes record the correct previous value. */
const ORGANIZATION_DEFAULTS_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended('deskvoice:defaults.organization', 0))";

/**
 * Save defaults for new organizations in a single transaction as the system role. Update each
 * field present in `change`, clear fields set to `null`, and leave omitted fields unchanged.
 * Each change records an `installation_setting_changed` audit event with the key, old and new
 * values, and actor. Reject unrecognized time zones and unsupported languages before writing.
 * If nothing changes, write nothing.
 */
export async function setOrganizationDefaults(db: Db, change: Partial<OrganizationDefaults>, actorAccountId: string, now: Date): Promise<OrganizationDefaults> {
  if (change.timezone != null && !isKnownTimeZone(change.timezone)) throw new Error("setOrganizationDefaults: timezone must be a known IANA time zone or null");
  if (change.language != null && !isOrganizationLanguage(change.language)) throw new Error("setOrganizationDefaults: language must be pt-BR, en, es or null");
  return withSystem(db, async (q) => {
    await q.exec(ORGANIZATION_DEFAULTS_LOCK_SQL);
    const current: OrganizationDefaults = { timezone: await defaultTimezone(q), language: await defaultLanguage(q) };
    if (change.timezone !== undefined) await writeDefault(q, DEFAULT_TIMEZONE_KEY, current.timezone, change.timezone, actorAccountId, now);
    if (change.language !== undefined) await writeDefault(q, DEFAULT_LANGUAGE_KEY, current.language, change.language, actorAccountId, now);
    return { timezone: change.timezone === undefined ? current.timezone : change.timezone, language: change.language === undefined ? current.language : change.language };
  });
}

/**
 * Save the text default and audit its previous and new values when it changes. Clearing a default
 * writes JSON `null` because the system role does not delete rows in `installation_settings`.
 * Both `defaultTimezone` and `defaultLanguage` interpret `null` as no default.
 */
async function writeDefault(q: OrgQuery, key: string, before: string | null, after: string | null, actorAccountId: string, now: Date): Promise<void> {
  if (before === after) return;
  await q.exec(
    "insert into installation_settings (key, value, updated_at) values ($1, coalesce(to_jsonb($2::text), 'null'::jsonb), $3) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at",
    [key, after, now],
  );
  await recordInstallationEvent(q, now, "installation_setting_changed", { actorAccountId, payload: { key, before, after } });
}
