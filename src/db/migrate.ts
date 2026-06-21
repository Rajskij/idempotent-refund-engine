import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { pool } from './pool';

/**
 * Apply db/schema.sql to the configured database, then exit.
 *
 * The schema is idempotent (every statement is `CREATE TABLE IF NOT EXISTS` /
 * `CREATE INDEX IF NOT EXISTS`), so re-running migrate is safe.
 */
async function main(): Promise<void> {
  // Resolve schema.sql relative to this file so the script works regardless of cwd.
  const schemaUrl = new URL('../../db/schema.sql', import.meta.url);
  const sql = await readFile(fileURLToPath(schemaUrl), 'utf8');

  await pool.query(sql);
  // eslint-disable-next-line no-console -- a migration script is allowed to log.
  console.log('migrate: schema applied');
}

main()
  .then(() => pool.end())
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error('migrate: failed', err);
    process.exit(1);
  });
