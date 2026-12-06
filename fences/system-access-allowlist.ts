/**
 * Product files outside `packages/core` that may call `withSystem`.
 *
 * `withSystem` opens the database with a role that spans organizations. Each query is responsible
 * for its own isolation. Give each exception a one-line reason. If it needs more explanation,
 * consider implementing the operation in `packages/core` with an isolation test beside it.
 */
export const SYSTEM_ACCESS_ALLOWLIST: Record<string, string> = {
  "apps/panel/src/server/context.ts": "finds the session by token hash before knowing the organization",
  "apps/panel/src/app/api/v1/system/health/route.ts": "serves the public health route without an organization session",
  "apps/panel/src/server/update.ts": "checks the installation-wide update agent and expires a stalled update request across organizations",
  "apps/panel/scripts/seed-demo.ts": "creates an organization for demo data",
  "apps/routines/src/cli/create-owner.ts": "creates the organization and its first user",
  "apps/routines/src/cli/migrate.ts": "sets database role passwords through the owner connection",
  "apps/routines/src/organization-deletions.ts": "finds organizations marked for installation-wide deletion",
  "apps/routines/src/runner.ts": "recovers a stuck task and finds the next scheduled task across organizations",
  "apps/voice/src/reconcile.ts": "closes orphaned calls and test runs across organizations at startup",
  "apps/voice/src/trunks.ts": "writes one Asterisk configuration with trunks from all organizations",
  "apps/voice/src/whatsapp-calls-deletion.ts": "finds organizations marked for deletion that still have a session and unpairs them from WaCalls",
};
