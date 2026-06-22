import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { sign } from '../src/lib/signature';
import { closeDb, createChargeViaApi, getApp, resetDb } from './helpers';

afterAll(closeDb);

const SECRET = process.env.WEBHOOK_SIGNING_SECRET ?? 'whsec_test';
const CHARGE_AMOUNT = 10_000;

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

/** A modeled operation in a generated sequence. */
type Op =
  | { kind: 'refund'; amount: number; key?: string }
  | { kind: 'webhook'; refundIndex: number; status: 'succeeded' | 'failed' };

/**
 * Generate a sequence of operations against a single charge:
 *  - random partial refunds (some sharing an idempotency key -> duplicate retries),
 *  - webhook status flips that reference a previously created refund by index,
 *    including failed->succeeded reactivations (the dangerous case).
 */
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant<'refund'>('refund'),
    amount: fc.integer({ min: 1, max: CHARGE_AMOUNT }),
    // ~half the refunds reuse one of a small pool of keys -> retries collide.
    key: fc.option(fc.constantFrom('ka', 'kb', 'kc'), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant<'webhook'>('webhook'),
    refundIndex: fc.integer({ min: 0, max: 9 }),
    status: fc.constantFrom<'succeeded' | 'failed'>('succeeded', 'failed'),
  }),
);

describe('property: active refund sum never exceeds charge amount', () => {
  it('holds after every step of thousands of random operation sequences', async () => {
    const app = getApp();
    let webhookEvtSeq = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
        // Fresh charge per generated sequence.
        await resetDb();
        const chargeId = await createChargeViaApi(CHARGE_AMOUNT);

        // Track created refund ids so webhook ops can target real refunds.
        const refundIds: string[] = [];

        for (const op of ops) {
          if (op.kind === 'refund') {
            const headers = op.key ? { 'idempotency-key': op.key } : undefined;
            const res = await app.inject({
              method: 'POST',
              url: `/charges/${chargeId}/refunds`,
              headers,
              payload: { amountMinor: op.amount },
            });
            // 201 (created), 409 (key reused w/ different fingerprint), or 422
            // (over-refund) are all valid outcomes.
            expect([201, 409, 422]).toContain(res.statusCode);
            if (res.statusCode === 201) {
              const id = (res.json() as { id: string }).id;
              if (!refundIds.includes(id)) refundIds.push(id);
            }
          } else {
            // Target an existing refund if one exists; otherwise skip this op.
            if (refundIds.length === 0) continue;
            const idx = op.refundIndex % refundIds.length;
            const refundId = refundIds[idx]!;
            const event = {
              id: `evt_${webhookEvtSeq++}`,
              type: 'refund.updated',
              data: { id: refundId, status: op.status },
            };
            const rawBody = JSON.stringify(event);
            const res = await app.inject({
              method: 'POST',
              url: '/webhooks/stripe',
              headers: {
                'stripe-signature': sign(rawBody, SECRET, Math.floor(Date.now() / 1000)),
                'content-type': 'application/json',
              },
              payload: rawBody,
            });
            // Webhooks are always acknowledged, even when the transition is refused.
            expect(res.statusCode).toBe(200);
          }

          // THE INVARIANT — checked after EVERY single step.
          expect(await activeSum(chargeId)).toBeLessThanOrEqual(CHARGE_AMOUNT);
        }
      }),
      // A few hundred sequences × up to 12 steps each = thousands of operations,
      // kept within the test timeout for a DB-backed property test.
      { numRuns: 300 },
    );
  });
});
