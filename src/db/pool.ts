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
 */
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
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
