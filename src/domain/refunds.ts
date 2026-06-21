import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../db/pool';
import { idempotencyConflict, notFound, overRefund } from '../lib/errors';

/** A charge row. Amounts are integer minor units (cents). */
export interface Charge {
  id: string;
  amount_minor: number;
  currency: string;
  status: string;
  created_at: string;
}

/** A refund row. */
export interface Refund {
  id: string;
  charge_id: string;
  amount_minor: number;
  status: string;
  reason: string | null;
  created_at: string;
}

/** What `GET /charges/:id` returns. */
export interface ChargeView {
  charge: Charge;
  refunds: Refund[];
  amountRefunded: number;
  refundable: number;
}

/** Input to `createRefund`. `requestHash` is computed by the caller (the route). */
export interface CreateRefundInput {
  chargeId: string;
  amountMinor: number;
  reason?: string;
  idempotencyKey?: string;
  requestHash: string;
}

/** The response a refund attempt produces: an HTTP status plus a JSON body. */
export interface RefundResult {
  status: number;
  body: unknown;
}

/**
 * Statuses that count toward "money already committed to be returned".
 * A `failed` refund frees its amount back up, so it is excluded from the sum.
 */
const ACTIVE_REFUND_STATUSES = ['succeeded', 'pending'] as const;

/**
 * Canonical request fingerprint for an idempotency key.
 *
 * Two retries are "the same request" iff they target the same charge with the
 * same amount and reason. We hash a canonical JSON object (fixed key order,
 * `reason` normalized to null) so the comparison is stable.
 */
export function computeRequestHash(input: {
  chargeId: string;
  amountMinor: number;
  reason?: string;
}): string {
  const canonical = JSON.stringify({
    chargeId: input.chargeId,
    amountMinor: input.amountMinor,
    reason: input.reason ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Insert a charge and return it. */
export async function createCharge(amountMinor: number, currency: string): Promise<Charge> {
  const { rows } = await pool.query<Charge>(
    `INSERT INTO charges (amount_minor, currency)
     VALUES ($1, $2)
     RETURNING id, amount_minor, currency, status, created_at`,
    [amountMinor, currency],
  );
  // The insert always returns exactly one row; trusting our own SQL here.
  return rows[0]!;
}

/** Read a charge together with its refunds and the derived refundable amount. */
export async function getChargeView(chargeId: string): Promise<ChargeView> {
  const chargeRes = await pool.query<Charge>(
    `SELECT id, amount_minor, currency, status, created_at
     FROM charges WHERE id = $1`,
    [chargeId],
  );
  const charge = chargeRes.rows[0];
  if (!charge) throw notFound('charge not found');

  const refundsRes = await pool.query<Refund>(
    `SELECT id, charge_id, amount_minor, status, reason, created_at
     FROM refunds WHERE charge_id = $1
     ORDER BY created_at ASC`,
    [chargeId],
  );
  const refunds = refundsRes.rows;

  // amountRefunded counts only active (non-failed) refunds, mirroring the
  // invariant enforced in createRefund.
  const amountRefunded = refunds
    .filter((r) => (ACTIVE_REFUND_STATUSES as readonly string[]).includes(r.status))
    .reduce((sum, r) => sum + r.amount_minor, 0);

  return {
    charge,
    refunds,
    amountRefunded,
    refundable: charge.amount_minor - amountRefunded,
  };
}

/**
 * Create a refund. The entire decision happens inside ONE transaction so that
 * the over-refund invariant and idempotency replay are both atomic.
 *
 * Concurrency model (why this never over-refunds):
 *   Step 1 takes `SELECT ... FOR UPDATE` on the parent charge row. Every refund
 *   for a given charge must acquire that same row lock, so refunds for one
 *   charge are fully serialized — only one transaction reads the running total
 *   and inserts at a time. Concurrent attempts queue on the lock; when they
 *   proceed they see each other's committed inserts and correctly hit the
 *   over-refund branch. Refunds for *different* charges lock different rows and
 *   run in parallel, so the serialization is per-charge, not global.
 */
export async function createRefund(input: CreateRefundInput): Promise<RefundResult> {
  const { chargeId, amountMinor, reason, idempotencyKey, requestHash } = input;

  return withTransaction(async (client) => {
    // 1. Lock the parent charge. This is the serialization point for all refunds
    //    on this charge and the foundation of the over-refund guarantee.
    const chargeRes = await client.query<Charge>(
      `SELECT id, amount_minor, currency, status, created_at
       FROM charges WHERE id = $1 FOR UPDATE`,
      [chargeId],
    );
    const charge = chargeRes.rows[0];
    if (!charge) throw notFound('charge not found');

    // 2. Idempotency replay check. If we've seen this key, either replay the
    //    stored response (same request) or reject the conflict (different request).
    if (idempotencyKey !== undefined) {
      const replay = await lookupIdempotencyKey(client, idempotencyKey, requestHash);
      if (replay) return replay;
    }

    // 3. Sum the money already committed to be returned on this charge.
    const sumRes = await client.query<{ already: number }>(
      `SELECT COALESCE(SUM(amount_minor), 0) AS already
       FROM refunds
       WHERE charge_id = $1 AND status IN ('succeeded', 'pending')`,
      [chargeId],
    );
    // BIGINT is parsed to a JS number by the pool's type parser (see db/pool.ts);
    // Number() is a defensive no-op that also tolerates a string if that ever changes.
    const alreadyRefunded = Number(sumRes.rows[0]!.already);

    // 4. Enforce the invariant: total refunded must never exceed the charge.
    if (alreadyRefunded + amountMinor > charge.amount_minor) {
      throw overRefund({
        chargeAmount: charge.amount_minor,
        alreadyRefunded,
        requested: amountMinor,
        refundable: charge.amount_minor - alreadyRefunded,
      });
    }

    // 5. Insert the refund and build the success body.
    const refundRes = await client.query<Refund>(
      `INSERT INTO refunds (charge_id, amount_minor, reason, status)
       VALUES ($1, $2, $3, 'succeeded')
       RETURNING id, charge_id, amount_minor, status, reason, created_at`,
      [chargeId, amountMinor, reason ?? null],
    );
    const refund = refundRes.rows[0]!;
    const result: RefundResult = { status: 201, body: refund };

    // 6. Persist the idempotency record so retries replay this exact response.
    if (idempotencyKey !== undefined) {
      const inserted = await client.query(
        `INSERT INTO idempotency_keys (key, request_hash, response_status, response_body)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (key) DO NOTHING`,
        [idempotencyKey, requestHash, result.status, JSON.stringify(result.body)],
      );

      // If nothing was inserted, a concurrent transaction committed this key
      // first. For the same charge this cannot happen (the FOR UPDATE above
      // serializes us), but the same key could be used against a *different*
      // charge that locks a different row and races us here. Resolve by reading
      // the winner's stored response: replay if the fingerprint matches, else 409.
      if (inserted.rowCount === 0) {
        const replay = await lookupIdempotencyKey(client, idempotencyKey, requestHash);
        if (replay) return replay;
        // lookup returned null only if the row vanished, which our schema never
        // allows; treat as a conflict defensively.
        throw idempotencyConflict();
      }
    }

    // 7. Commit happens in withTransaction once we return.
    return result;
  });
}

/**
 * Look up an idempotency key inside the current transaction.
 *
 * Returns the stored response (for replay) when the fingerprint matches, throws
 * a 409 when the same key was used for a different request, or returns null when
 * the key is unknown.
 */
async function lookupIdempotencyKey(
  client: PoolClient,
  key: string,
  requestHash: string,
): Promise<RefundResult | null> {
  const res = await client.query<{
    request_hash: string;
    response_status: number;
    response_body: unknown;
  }>(
    `SELECT request_hash, response_status, response_body
     FROM idempotency_keys WHERE key = $1`,
    [key],
  );
  const row = res.rows[0];
  if (!row) return null;

  if (row.request_hash !== requestHash) {
    throw idempotencyConflict({ key });
  }
  // response_body is JSONB; pg already parsed it into a JS value.
  return { status: row.response_status, body: row.response_body };
}

/**
 * Apply a webhook-driven status change to a refund.
 *
 * Returns the number of rows updated (0 if the refund id is unknown). Idempotent:
 * re-applying the same status is harmless.
 */
export async function updateRefundStatus(
  refundId: string,
  status: 'succeeded' | 'failed',
): Promise<number> {
  const res = await pool.query(`UPDATE refunds SET status = $2 WHERE id = $1`, [
    refundId,
    status,
  ]);
  return res.rowCount ?? 0;
}
