import { Pool, type PoolClient, types } from 'pg';

/**
 * Parse Postgres BIGINT (type OID 20) into a JS number instead of the default
 * string. Every amount in this service is an integer count of currency minor
 * units (cents), comfortably within Number.MAX_SAFE_INTEGER, so a number is both
 * safe and what the rest of the code expects. Without this, `SUM(amount_minor)`
 * and `amount_minor` come back as strings and arithmetic silently concatenates.
 */
types.setTypeParser(types.builtins.INT8, (value: string) => Number(value));

/**
 * A single shared connection pool for the whole process.
 *
 * `DATABASE_URL` is read lazily at module load. In tests and in production the
 * variable is set before the app is built, so there is no race here.
 *
 * Pool sizing and timeouts are explicit so failure modes are bounded:
 *  - `max`: cap concurrent connections so a burst can't exhaust Postgres.
 *  - `connectionTimeoutMillis`: fail fast if the pool can't hand out a client
 *    (e.g. DB down / all connections busy) instead of hanging the request.
 *  - `idleTimeoutMillis`: release idle connections back to the OS.
 */
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  // Per-connection safety timeouts applied by Postgres at connection startup
  // (no client-side race — these are sent in the startup `options` packet and
  // persist for the connection's whole pooled life):
  //  - statement_timeout (10s): no single statement runs unbounded.
  //  - lock_timeout (5s): a refund waiting on the per-charge `FOR UPDATE` row
  //    lock gives up after 5s with a clean `lock_not_available` error (mapped to
  //    a 503 upstream) instead of blocking forever behind a stuck holder. We keep
  //    plain `FOR UPDATE` (not `NOWAIT`) on purpose: queuing on the lock is the
  //    desired serialization; the timeout is only a safety net for a stuck txn.
  options: '-c statement_timeout=10000 -c lock_timeout=5000',
});

/**
 * Run `fn` inside a single SQL transaction.
 *
 * The contract is the part that matters for correctness:
 *  - one dedicated client is checked out for the whole transaction, so every
 *    statement (locks included) runs on the same physical connection;
 *  - we COMMIT only if `fn` resolves;
 *  - any throw triggers a ROLLBACK and the error is re-thrown unchanged;
 *  - the client is always released back to the pool, success or failure.
 *
 * This is the building block the refund flow relies on: a `SELECT ... FOR UPDATE`
 * taken inside `fn` holds its row lock until this function commits or rolls back.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // Best-effort rollback. If the connection is already broken the ROLLBACK may
    // itself throw; we swallow that so the original error surfaces to the caller.
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore — original error is more useful
    }
    throw err;
  } finally {
    client.release();
  }
}
