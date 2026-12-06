import type { Pool, PoolClient, QueryResultRow } from "pg";
import { storableParam } from "./storable";
import type { Db, OrgQuery } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in an organization-scoped transaction. RLS policies restrict reads and writes to that
 * organization's rows. Commit if `fn` returns and roll back if it throws.
 */
export function withOrg<T>(db: Db, organizationId: string, fn: (q: OrgQuery) => Promise<T>): Promise<T> {
  if (!UUID.test(organizationId)) return Promise.reject(new Error(`withOrg: invalid organization id ${JSON.stringify(organizationId)}`));
  return transaction(db.pool, organizationId, fn);
}

/**
 * Cross-organization transaction through the system role (`db.systemPool`). Use only when the
 * organization cannot be known before querying, such as sign-in by email, queue processing, or
 * routing a call by dialed number. Never pass SQL built from external text. `q.organizationId` is
 * empty, so every write must specify the row's organization.
 */
export function withSystem<T>(db: Db, fn: (q: OrgQuery) => Promise<T>): Promise<T> {
  if (!db.systemPool) {
    return Promise.reject(new Error("withSystem: this Db has no system pool. Create it with createDb(url, systemUrl) (SYSTEM_DATABASE_URL)."));
  }
  return transaction(db.systemPool, "", fn);
}

async function transaction<T>(pool: Pool, organizationId: string, fn: (q: OrgQuery) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("begin");
    // Third argument `true` scopes the setting to the transaction so it cannot leak to the next use
    // of the connection.
    if (organizationId !== "") await client.query("select set_config('app.organization_id', $1, true)", [organizationId]);
    const result = await fn(orgQuery(client, organizationId));
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch (rollbackError) {
      // If rollback fails, discard the connection so the pool never receives it with an open
      // transaction.
      broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

/**
 * Three ways to query inside the transaction. Every parameter goes through `storableParam` before
 * reaching the driver. This removes `U+0000`, which Postgres rejects, before writing.
 */
function orgQuery(client: PoolClient, organizationId: string): OrgQuery {
  const query = <T extends QueryResultRow>(sql: string, params?: unknown[]) => client.query<T>(sql, params?.map(storableParam));
  return {
    organizationId,
    async many<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]> {
      return (await query<T>(sql, params)).rows;
    },
    async one<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T | null> {
      return (await query<T>(sql, params)).rows[0] ?? null;
    },
    async exec(sql: string, params?: unknown[]): Promise<number> {
      return (await query(sql, params)).rowCount ?? 0;
    },
  };
}
