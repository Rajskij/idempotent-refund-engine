import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { sign } from '../src/lib/signature';
import { closeDb, createChargeViaApi, getApp, resetDb } from './helpers';

beforeEach(resetDb);
afterAll(closeDb);

const SECRET = process.env.WEBHOOK_SIGNING_SECRET ?? 'whsec_test';

/** POST a signed webhook event and return the injected response. */
async function postWebhook(event: unknown) {
  const rawBody = JSON.stringify(event);
  return getApp().inject({
    method: 'POST',
    url: '/webhooks/stripe',
    headers: {
      'stripe-signature': sign(rawBody, SECRET, Math.floor(Date.now() / 1000)),
      'content-type': 'application/json',
    },
    payload: rawBody,
  });
}

/** Active (succeeded|pending) refund total for a charge, read from the DB. */
async function activeSum(chargeId: string): Promise<number> {
  const res = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount_minor), 0) AS total
     FROM refunds
     WHERE charge_id = $1 AND status IN ('succeeded', 'pending')`,
    [chargeId],
  );
  return Number(res.rows[0]!.total);
}

/** Create a refund via the API and return its id. */
async function refund(chargeId: string, amountMinor: number): Promise<{ status: number; id?: string }> {
  const res = await getApp().inject({
    method: 'POST',
    url: `/charges/${chargeId}/refunds`,
    payload: { amountMinor },
  });
  const body = res.json() as { id?: string };
  return { status: res.statusCode, id: body.id };
}

describe('fixed gaps', () => {
  it('(a) refuses a failed->succeeded webhook resurrection that would over-refund', async () => {
    const chargeId = await createChargeViaApi(10_000);

    // Refund A takes the whole charge.
    const a = await refund(chargeId, 10_000);
    expect(a.status).toBe(201);

    // Webhook flips A to failed, freeing the headroom.
    const failEvt = await postWebhook({
      id: 'evt_a_failed',
      type: 'refund.updated',
      data: { id: a.id, status: 'failed' },
    });
    expect(failEvt.statusCode).toBe(200);

    // Refund B re-takes the whole charge using the freed headroom.
    const b = await refund(chargeId, 10_000);
    expect(b.status).toBe(201);
    expect(await activeSum(chargeId)).toBe(10_000);

    // Webhook now tries to resurrect A (failed -> succeeded). Applying it would
    // make the active total A+B = 20000 > 10000. It must be REFUSED, but the
    // event is still acknowledged (200).
    const resurrect = await postWebhook({
      id: 'evt_a_succeeded',
      type: 'refund.updated',
      data: { id: a.id, status: 'succeeded' },
    });
    expect(resurrect.statusCode).toBe(200);
    expect(resurrect.json()).toEqual({ received: true });

    // The invariant holds: the charge total never exceeded its amount.
    expect(await activeSum(chargeId)).toBe(10_000);

    // A is still failed in the DB (the resurrection was not applied).
    const aStatus = await pool.query<{ status: string }>(
      'SELECT status FROM refunds WHERE id = $1',
      [a.id],
    );
    expect(aStatus.rows[0]!.status).toBe('failed');
  });

  it('(b) a failed refund frees headroom end-to-end', async () => {
    const chargeId = await createChargeViaApi(10_000);

    // Refund to the limit.
    const first = await refund(chargeId, 10_000);
    expect(first.status).toBe(201);

    // GET shows nothing refundable.
    const beforeFail = await getApp().inject({ method: 'GET', url: `/charges/${chargeId}` });
    expect((beforeFail.json() as { refundable: number }).refundable).toBe(0);

    // Webhook marks it failed.
    const failEvt = await postWebhook({
      id: 'evt_free',
      type: 'refund.updated',
      data: { id: first.id, status: 'failed' },
    });
    expect(failEvt.statusCode).toBe(200);

    // GET now shows the headroom restored.
    const afterFail = await getApp().inject({ method: 'GET', url: `/charges/${chargeId}` });
    const view = afterFail.json() as { amountRefunded: number; refundable: number };
    expect(view.amountRefunded).toBe(0);
    expect(view.refundable).toBe(10_000);

    // A brand-new full refund now succeeds against the freed headroom.
    const second = await refund(chargeId, 10_000);
    expect(second.status).toBe(201);
    expect(await activeSum(chargeId)).toBe(10_000);
  });

  it('(c) replays the SAME 422 for a repeated idempotency key after an over-refund', async () => {
    const app = getApp();
    const chargeId = await createChargeViaApi(10_000);

    // Commit 8000 so a 5000 refund would over-refund.
    expect((await refund(chargeId, 8_000)).status).toBe(201);

    const headers = { 'idempotency-key': 'over-key' };
    const payload = { amountMinor: 5_000 };

    const first = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      headers,
      payload,
    });
    expect(first.statusCode).toBe(422);
    expect((first.json() as { error: { code: string } }).error.code).toBe('over_refund');

    // Retry with the same key replays the SAME cached 422 — not a fresh evaluation.
    const retry = await app.inject({
      method: 'POST',
      url: `/charges/${chargeId}/refunds`,
      headers,
      payload,
    });
    expect(retry.statusCode).toBe(422);
    expect(retry.json()).toEqual(first.json());

    // No refund row was created by either the original 422 or its replay.
    const count = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::int AS count FROM refunds WHERE charge_id = $1 AND amount_minor = 5000",
      [chargeId],
    );
    expect(Number(count.rows[0]!.count)).toBe(0);
  });

  it('(c2) replays the SAME 404 for a repeated idempotency key on a missing charge', async () => {
    const app = getApp();
    const missing = '00000000-0000-4000-8000-000000000000';
    const headers = { 'idempotency-key': 'missing-key' };
    const payload = { amountMinor: 1_000 };

    const first = await app.inject({
      method: 'POST',
      url: `/charges/${missing}/refunds`,
      headers,
      payload,
    });
    expect(first.statusCode).toBe(404);

    const retry = await app.inject({
      method: 'POST',
      url: `/charges/${missing}/refunds`,
      headers,
      payload,
    });
    expect(retry.statusCode).toBe(404);
    expect(retry.json()).toEqual(first.json());
  });

  it('(d) exact-boundary refund (sum == amount) succeeds; +1 over fails', async () => {
    const chargeId = await createChargeViaApi(10_000);

    // 7000 + 3000 == 10000 exactly: both succeed.
    expect((await refund(chargeId, 7_000)).status).toBe(201);
    expect((await refund(chargeId, 3_000)).status).toBe(201);
    expect(await activeSum(chargeId)).toBe(10_000);

    // One more minor unit over the boundary fails.
    expect((await refund(chargeId, 1)).status).toBe(422);
    expect(await activeSum(chargeId)).toBe(10_000);
  });
});
