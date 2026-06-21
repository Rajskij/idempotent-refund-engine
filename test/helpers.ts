import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { pool } from '../src/db/pool';

/**
 * One app instance shared across every test in a file. `inject` doesn't open a
 * real socket, so a single instance is enough and avoids port churn.
 */
let app: FastifyInstance | undefined;

export function getApp(): FastifyInstance {
  if (!app) app = buildApp();
  return app;
}

/**
 * Reset all four tables to a clean slate. CASCADE drops dependent refund rows;
 * RESTART IDENTITY is harmless here (ids are UUIDs) but keeps the reset total.
 */
export async function resetDb(): Promise<void> {
  await pool.query(
    'TRUNCATE charges, refunds, idempotency_keys, processed_webhooks RESTART IDENTITY CASCADE',
  );
}

/** Close the shared pool after a test file finishes. */
export async function closeDb(): Promise<void> {
  await pool.end();
}

/** Create a charge via the API and return its id. */
export async function createChargeViaApi(
  amountMinor: number,
  currency = 'usd',
): Promise<string> {
  const res = await getApp().inject({
    method: 'POST',
    url: '/charges',
    payload: { amountMinor, currency },
  });
  const body = res.json() as { id: string };
  return body.id;
}
