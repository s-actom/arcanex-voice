import { randomUUID } from "node:crypto";
import { createDb } from "../src/db";
import type { Db } from "../src/types";
import { withSystem } from "../src/with-org";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: database tests run through "pnpm test:db" (scripts/test-db-setup.ts)`);
  return value;
}

/**
 * `app` contains the product’s two pools: application, subject to RLS, and system for `withSystem`. `owner`
 * is the schema owner and can read all rows.
 */
export function openTestDbs(): { app: Db; owner: Db } {
  return {
    app: createDb(requireEnv("TEST_DATABASE_URL"), requireEnv("TEST_SYSTEM_DATABASE_URL")),
    owner: createDb(requireEnv("TEST_MIGRATION_DATABASE_URL")),
  };
}

/** Give each test file its own organizations so it does not depend on another file’s data. */
export async function createOrganization(app: Db, label: string): Promise<string> {
  const id = randomUUID();
  await withSystem(app, (q) => q.exec("insert into organizations (id, name) values ($1, $2)", [id, label]));
  return id;
}

export async function createCall(app: Db, organizationId: string, startedAt: Date): Promise<string> {
  const id = randomUUID();
  await withSystem(app, (q) =>
    q.exec("insert into calls (id, organization_id, direction, channel, status, started_at) values ($1, $2, 'inbound', 'phone', 'in_progress', $3)", [id, organizationId, startedAt]),
  );
  return id;
}

/** Wait for a condition driven by a database notification without sleeping for a fixed duration. */
export async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Write handoff destinations without the organization trigger, simulating a manually altered database to
 * verify read-time checks. Only schema owner `owner` may do it, and one transaction prevents other
 * connections from seeing the trigger disabled.
 */
export async function forceHandoffTargets(owner: Db, agentId: string, targets: string[]): Promise<void> {
  const client = await owner.pool.connect();
  try {
    await client.query("begin");
    await client.query("alter table agents disable trigger agents_handoff_targets_check");
    await client.query("update agents set agent_handoff_targets = $2 where id = $1", [agentId, targets]);
    await client.query("alter table agents enable trigger agents_handoff_targets_check");
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Restore initial installation state: no founding organization, explicit list, or marked accounts. Database
 * files share global installation administrator state and run serially. Only schema owner `owner` can clear
 * `installation.admins_explicit_at`.
 */
export async function clearInstallationState(owner: Db): Promise<void> {
  await owner.pool.query("delete from installation_settings where key in ('installation.founding_organization_id', 'installation.admins_explicit_at', 'defaults.limits', 'defaults.timezone', 'defaults.language')");
  await owner.pool.query("update accounts set installation_admin_at = null where installation_admin_at is not null");
}
