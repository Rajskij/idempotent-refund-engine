import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { pool } from './pool';

/**
 * Apply db/schema.sql to the configured database, then exit.
 *
 * The schema is idempotent and re-running migrate is safe: tables/indexes use
 * `IF NOT EXISTS`, the over-refund function uses `CREATE OR REPLACE FUNCTION`,
 * and its trigger is reinstalled with `DROP TRIGGER IF EXISTS` + `CREATE TRIGGER`.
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
