import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { closeDb, createChargeViaApi, getApp, resetDb } from './helpers';

beforeEach(resetDb);
afterAll(closeDb);

describe('refunds', () => {
  it('accumulates partial refunds and rejects over-refund', async () => {
    const app = getApp();
    const chargeId = await createChargeViaApi(10_000);

    const first = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      payload: { amountMinor: 3_000 },
    });
    expect(first.statusCode).toBe(201);

    const second = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      payload: { amountMinor: 4_000 },
    });
    expect(second.statusCode).toBe(201);

    const view = await app.inject({ method: 'GET', url: `/charges/${chargeId}` });
    expect(view.statusCode).toBe(200);
    const viewBody = view.json() as { amountRefunded: number; refundable: number };
    expect(viewBody.amountRefunded).toBe(7_000);
    expect(viewBody.refundable).toBe(3_000);

    // 5000 would push the total to 12000 > 10000 -> 422 with refundable 3000.
    const over = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      payload: { amountMinor: 5_000 },
    });
    expect(over.statusCode).toBe(422);
    const overBody = over.json() as {
      error: { code: string; details: { refundable: number } };
    };
    expect(overBody.error.code).toBe('over_refund');
    expect(overBody.error.details.refundable).toBe(3_000);
  });

  it('replays the same refund for a repeated idempotency key', async () => {
    const app = getApp();
    const chargeId = await createChargeViaApi(10_000);

    const headers = { 'idempotency-key': 'k1' };
    const payload = { amountMinor: 2_000 };

    const first = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      headers,
      payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      headers,
      payload,
    });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);

    const firstId = (first.json() as { id: string }).id;
    const secondId = (second.json() as { id: string }).id;
    expect(secondId).toBe(firstId);

    // Exactly one physical refund row exists.
    const count = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::int AS count FROM refunds WHERE charge_id = $1',
      [chargeId],
    );
    expect(Number(count.rows[0]!.count)).toBe(1);
  });

  it('rejects a reused idempotency key with a different request', async () => {
    const app = getApp();
    const chargeId = await createChargeViaApi(10_000);

    await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      headers: { 'idempotency-key': 'k1' },
      payload: { amountMinor: 2_000 },
    });

    const conflict = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      headers: { 'idempotency-key': 'k1' },
      payload: { amountMinor: 3_000 },
    });

    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { error: { code: string } }).error.code).toBe(
      'idempotency_conflict',
    );
  });

  it('rejects non-positive amounts with 400', async () => {
    const app = getApp();
    const chargeId = await createChargeViaApi(10_000);

    for (const amountMinor of [0, -100]) {
      const res = await app.inject({
        method: 'POST',
        url: `/charges/${chargeId}/refunds`,
        payload: { amountMinor },
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('returns 404 for a refund on an unknown charge', async () => {
    const app = getApp();
    // A well-formed UUID that does not exist.
    const missing = '00000000-0000-4000-8000-000000000000';
    const res = await app.inject({
      method: 'POST',
      url: `/charges/${missing}/refunds`,
      payload: { amountMinor: 1_000 },
    });
    expect(res.statusCode).toBe(404);
  });
});
