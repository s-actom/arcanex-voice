import { Pool } from "pg";
import type { Db } from "./types";

/**
 * `url` connects as the application role under RLS. `systemUrl` connects as the system role.
 * Without it, `Db` cannot use `withSystem` or the queue.
 */
export function createDb(url: string, systemUrl?: string): Db {
  const pool = openPool(url);
  const systemPool = systemUrl === undefined ? undefined : openPool(systemUrl);
  return {
    pool,
    systemPool,
    async close() {
      await Promise.all([pool.end(), systemPool?.end()]);
    },
  };
}

function openPool(url: string): Pool {
  const pool = new Pool({ connectionString: url });
  // A dropped idle connection, such as after a database restart, emits `error` on the pool. Without
  // a listener it takes down the process. The pool already discards the connection. Any real
  // failure surfaces on the next query, where the caller can handle it.
  pool.on("error", () => undefined);
  return pool;
}

/**
 * Listens for NOTIFY on a channel (`tasks`, `approvals`, `call_events`) and returns a function that
 * ends the subscription. Each subscription holds a pool connection. If that connection drops, the
 * subscription ends and `onError` lets the caller reopen it. Without `onError` the failure
 * deliberately takes down the process because a dead subscription silently stops the queue.
 */
export async function listen(
  db: Db,
  channel: string,
  onPayload: (payload: string) => void,
  onError?: (error: Error) => void,
): Promise<() => Promise<void>> {
  // The channel name goes into the command text because LISTEN takes no parameter.
  if (!/^[a-z_][a-z0-9_]*$/.test(channel)) throw new Error(`Invalid channel name: ${JSON.stringify(channel)}`);

  const client = await db.pool.connect();
  let open = true;
  client.on("notification", (message) => {
    if (message.channel === channel) onPayload(message.payload ?? "");
  });
  client.on("error", (error) => {
    open = false;
    client.release(error);
    if (!onError) throw error;
    onError(error);
  });

  try {
    await client.query(`listen ${channel}`);
  } catch (error) {
    open = false;
    client.release(true);
    throw error;
  }

  return async () => {
    if (!open) return;
    open = false;
    client.removeAllListeners("notification");
    // Destroy the connection so a lingering LISTEN cannot go back to the pool.
    client.release(true);
  };
}

/**
 * Number of connections listening on `channel` in this database. Every `listen` subscription holds
 * a connection whose last query is `listen <channel>`. Postgres exposes that text in
 * `pg_stat_activity` to sessions with the same role, so use the application pool, as `listen` does.
 * Another role would see hidden query text and return zero.
 */
export async function countListeners(db: Db, channel: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>(
    "select count(*)::int as n from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and query = $1",
    [`listen ${channel}`],
  );
  return rows[0]?.n ?? 0;
}
