import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { closeDb, createChargeViaApi, getApp, resetDb } from './helpers';

beforeEach(resetDb);
afterAll(closeDb);

/** Sum of active (non-failed) refund amounts for a charge, straight from the DB. */
async function sumRefunds(chargeId: string): Promise<number> {
  const res = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount_minor), 0) AS total
     FROM refunds
     WHERE charge_id = $1 AND status IN ('succeeded', 'pending')`,
    [chargeId],
  );
  return Number(res.rows[0]!.total);
}

describe('concurrency', () => {
  it('never over-refunds under 20 parallel attempts (no idempotency key)', async () => {
    const app = getApp();
    const chargeId = await createChargeViaApi(10_000);

    // 20 refunds of 1000 fired at once. The charge only covers 10 of them.
    const attempts = Array.from({ length: 20 }, () =>
      app.inject({
        method: 'POST',
        url: `/charges/${chargeId}/refunds`,
        payload: { amountMinor: 1_000 },
      }),
    );
    const responses = await Promise.all(attempts);

    const accepted = responses.filter((r) => r.statusCode === 201).length;
    const rejected = responses.filter((r) => r.statusCode === 422).length;

    expect(accepted).toBe(10);
    expect(rejected).toBe(10);

    // The invariant: committed refunds total exactly the charge, never more.
    expect(await sumRefunds(chargeId)).toBe(10_000);
  });

  it('creates exactly one refund for 25 parallel calls sharing an idempotency key', async () => {
    const app = getApp();
    const chargeId = await createChargeViaApi(5_000);

    const attempts = Array.from({ length: 25 }, () =>
      app.inject({
        method: 'POST',
        url: `/charges/${chargeId}/refunds`,
        headers: { 'idempotency-key': 'same-key' },
        payload: { amountMinor: 1_000 },
      }),
    );
    const responses = await Promise.all(attempts);

    // Every response is a 201 carrying the one and only refund id.
    const ids = new Set<string>();
    for (const r of responses) {
      expect(r.statusCode).toBe(201);
      ids.add((r.json() as { id: string }).id);
    }
    expect(ids.size).toBe(1);

    // And the database holds a single refund row.
    const count = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::int AS count FROM refunds WHERE charge_id = $1',
      [chargeId],
    );
    expect(Number(count.rows[0]!.count)).toBe(1);
  });
});
