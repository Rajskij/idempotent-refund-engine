import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { sign } from '../src/lib/signature';
import { closeDb, createChargeViaApi, getApp, resetDb } from './helpers';

beforeEach(resetDb);
afterAll(closeDb);

const SECRET = process.env.WEBHOOK_SIGNING_SECRET ?? 'whsec_test';

/** Create a charge + refund and return the refund id, for status-update tests. */
async function createRefund(amountMinor: number): Promise<string> {
  const app = getApp();
  const chargeId = await createChargeViaApi(amountMinor * 2);
  const res = await app.inject({
    method: 'POST',
    url: `/charges/${chargeId}/refunds`,
    payload: { amountMinor },
  });
  return (res.json() as { id: string }).id;
}

/** Read a refund's status straight from the DB. */
async function refundStatus(refundId: string): Promise<string> {
  const res = await pool.query<{ status: string }>(
    'SELECT status FROM refunds WHERE id = $1',
    [refundId],
  );
  return res.rows[0]!.status;
}

describe('stripe webhook', () => {
  it('verifies a forged-but-valid signature and updates refund status', async () => {
    const app = getApp();
    const refundId = await createRefund(2_000);

    const event = {
      id: 'evt_1',
      type: 'refund.updated',
      data: { id: refundId, status: 'failed' },
    };
    const rawBody = JSON.stringify(event);
    const signature = sign(rawBody, SECRET, Math.floor(Date.now() / 1000));

    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers: { 'stripe-signature': signature, 'content-type': 'application/json' },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });
    expect(await refundStatus(refundId)).toBe('failed');
  });

  it('rejects a tampered or absent signature with 400', async () => {
    const app = getApp();
    const event = { id: 'evt_2', type: 'refund.updated', data: {} };
    const rawBody = JSON.stringify(event);
    const validSig = sign(rawBody, SECRET, Math.floor(Date.now() / 1000));

    // Tampered: flip the signature but keep the structure.
    const tampered = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers: {
        'stripe-signature': `${validSig}00`,
        'content-type': 'application/json',
      },
      payload: rawBody,
    });
    expect(tampered.statusCode).toBe(400);

    // Absent: no signature header at all.
    const absent = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    });
    expect(absent.statusCode).toBe(400);
  });

  it('dedupes a repeated event id without reprocessing', async () => {
    const app = getApp();
    const refundId = await createRefund(2_000);

    const event = {
      id: 'evt_dup',
      type: 'refund.updated',
      data: { id: refundId, status: 'failed' },
    };
    const rawBody = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const headers = {
      'stripe-signature': sign(rawBody, SECRET, ts),
      'content-type': 'application/json',
    };

    const first = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers,
      payload: rawBody,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ received: true });
    expect(await refundStatus(refundId)).toBe('failed');

    // Flip the row back, then resend the SAME event id. If it were reprocessed,
    // the status would go back to 'failed'. Dedup must leave it untouched.
    await pool.query('UPDATE refunds SET status = $2 WHERE id = $1', [
      refundId,
      'succeeded',
    ]);

    const second = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers,
      payload: rawBody,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ received: true, duplicate: true });
    // Untouched: still 'succeeded', proving no reprocessing happened.
    expect(await refundStatus(refundId)).toBe('succeeded');
  });
});
