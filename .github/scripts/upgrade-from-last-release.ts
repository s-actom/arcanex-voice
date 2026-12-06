/**
 * Verify that the current migrations preserve data from the most recent release.
 * The test migrates an empty database to that release, inserts a sample organization,
 * and runs the current migrations through the same executor used by the updater.
 *
 *   tsx .github/scripts/upgrade-from-last-release.ts <database-url> <released-migrations> <current-migrations>
 */
import { createDb, runMigrations } from "../../packages/core/src/index";

const [url, previousDir, currentDir] = process.argv.slice(2);
if (!url || !previousDir || !currentDir) {
  process.stderr.write("Usage: upgrade-from-last-release.ts <url> <released-migrations> <current-migrations>\n");
  process.exit(2);
}

const SAMPLE_ORG = "Upgrade Test Org";
const db = createDb(url);
try {
  const fromRelease = await runMigrations(db, previousDir);
  // An organization row has existed since the first migration.
  await db.pool.query("insert into organizations (name) values ($1)", [SAMPLE_ORG]);
  const fromThisCommit = await runMigrations(db, currentDir);
  const { rows } = await db.pool.query("select count(*)::int as total from organizations where name = $1", [SAMPLE_ORG]);
  if (rows[0]?.total !== 1) throw new Error(`The sample organization did not survive the upgrade. Expected one row, found ${String(rows[0]?.total)}.`);
  process.stdout.write(`Previous release applied ${fromRelease.length} migration(s). The current commit applied ${fromThisCommit.length} more. The sample organization remained.\n`);
} finally {
  await db.close();
}
