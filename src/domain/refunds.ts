import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../db/pool';
import {
  idempotencyConflict,
  notFound,
  overRefund,
  OVER_REFUND_SQLSTATE,
  pgErrorCode,
} from '../lib/errors';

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
 * Idempotency model (Stripe-style — cache EVERY outcome, not just success):
 *   Each business outcome (201 success, 404 charge-not-found, 422 over-refund)
 *   is computed as a plain `RefundResult` value, NOT thrown, then persisted under
 *   the idempotency key in the SAME transaction and committed. A retry with that
 *   key therefore replays the exact stored response — a retry after a 422 replays
 *   422, a retry after a 404 replays 404 — instead of re-evaluating and possibly
 *   returning a different result. The only responses that are NOT cached are:
 *     - 409 idempotency conflict (the conflict itself is the response), and
 *     - pre-transaction 400 validation (handled by zod in the route, before us).
 *
 * Concurrency model (why this never over-refunds):
 *   The FIRST statement takes `SELECT ... FOR UPDATE` on the parent charge row.
 *   Every refund for a given charge must acquire that same row lock, so refunds
 *   for one charge are fully serialized — only one transaction reads the running
 *   total and inserts at a time. The idempotency replay check happens UNDER that
 *   lock, so a serialized retry sees the prior transaction's committed key and
 *   replays *before* inserting anything (no orphan refund rows). Concurrent
 *   attempts queue on the lock; when they proceed they see each other's committed
 *   inserts and correctly hit the over-refund branch. Refunds for *different*
 *   charges lock different rows and run in parallel, so serialization is
 *   per-charge, not global. The DB-level `trg_no_over_refund` trigger is a
 *   structural backstop behind this check.
 */
export async function createRefund(input: CreateRefundInput): Promise<RefundResult> {
  const { chargeId, amountMinor, reason, idempotencyKey, requestHash } = input;

  return withTransaction(async (client) => {
    // 1. Lock the parent charge FIRST. This is the serialization point: it both
    //    founds the over-refund guarantee and ensures the idempotency check below
    //    runs after any earlier same-charge transaction has committed its key.
    const chargeRes = await client.query<Charge>(
      `SELECT id, amount_minor, currency, status, created_at
       FROM charges WHERE id = $1 FOR UPDATE`,
      [chargeId],
    );
    const charge = chargeRes.rows[0];

    // 2. Idempotency replay check, under the lock. If we've seen this key, replay
    //    the stored response (same request) or throw 409 (different request). A
    //    replay short-circuits — including cached 404/422 replays, the whole point
    //    of caching all outcomes. (For a 404 there is no charge to lock, but the
    //    key persistence + ON CONFLICT path below still makes concurrent 404s with
    //    the same key consistent.)
    if (idempotencyKey !== undefined) {
      const replay = await lookupIdempotencyKey(client, idempotencyKey, requestHash);
      if (replay) return replay;
    }

    // 3. Evaluate the business outcome. NEVER throws for 201/404/422 — returns the
    //    response we will both send and cache.
    const result = await evaluateRefund(client, charge, chargeId, amountMinor, reason);

    // 4. Persist the idempotency record so retries replay this exact response,
    //    whatever its status. Commit (in withTransaction) makes it durable.
    if (idempotencyKey !== undefined) {
      const inserted = await client.query(
        `INSERT INTO idempotency_keys (key, request_hash, response_status, response_body)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (key) DO NOTHING`,
        [idempotencyKey, requestHash, result.status, JSON.stringify(result.body)],
      );

      // Nothing inserted => a concurrent transaction committed this key first.
      // For the SAME charge this cannot happen: the FOR UPDATE serializes us and
      // we already replayed at step 2 without inserting. So a conflict here means
      // the same key was used against a *different* charge (or a 404, which holds
      // no lock) and that racer won. The fingerprints necessarily differ (chargeId
      // is part of the hash), so this is a genuine conflict: throwing 409 rolls
      // back THIS transaction — including any refund we inserted at step 3 — so no
      // orphan refund is committed. We still re-look-up first to stay correct if a
      // future change ever makes a same-fingerprint cross-charge replay possible.
      if (inserted.rowCount === 0) {
        const replay = await lookupIdempotencyKey(client, idempotencyKey, requestHash);
        if (replay) return replay;
        // lookup returned null only if the row vanished, which our schema never
        // allows; treat as a conflict defensively.
        throw idempotencyConflict();
      }
    }

    // 5. Commit happens in withTransaction once we return.
    return result;
  });
}

/**
 * Decide the outcome of a refund attempt. The caller has already taken the
 * `FOR UPDATE` lock on `charge` (passed in) and done the idempotency replay
 * check, so this is pure decision logic.
 *
 * Returns a `RefundResult` for every business outcome (201/404/422) rather than
 * throwing, so the caller can cache it under the idempotency key.
 */
async function evaluateRefund(
  client: PoolClient,
  charge: Charge | undefined,
  chargeId: string,
  amountMinor: number,
  reason: string | undefined,
): Promise<RefundResult> {
  if (!charge) {
    // 404 is a cacheable business outcome, not an exception.
    return { status: 404, body: { error: { code: 'not_found', message: 'charge not found' } } };
  }

  // Sum the money already committed to be returned on this charge.
  const sumRes = await client.query<{ already: number }>(
    `SELECT COALESCE(SUM(amount_minor), 0) AS already
     FROM refunds
     WHERE charge_id = $1 AND status IN ('succeeded', 'pending')`,
    [chargeId],
  );
  // BIGINT is parsed to a JS number by the pool's type parser (see db/pool.ts);
  // Number() is a defensive no-op that also tolerates a string if that ever changes.
  const alreadyRefunded = Number(sumRes.rows[0]!.already);

  // Enforce the invariant: total refunded must never exceed the charge.
  if (alreadyRefunded + amountMinor > charge.amount_minor) {
    return overRefundResult(charge.amount_minor, alreadyRefunded, amountMinor);
  }

  // Insert the refund. The DB trigger re-checks the invariant; if a writer we
  // didn't account for slipped a row in, the trigger raises OR001 and we map it
  // to the same 422 rather than letting a 500 escape. A SAVEPOINT lets us recover
  // the transaction after the trigger aborts it (a raised exception poisons the
  // whole transaction until we roll back to a savepoint) so we can still read the
  // current total for the 422 body and commit the idempotency record.
  await client.query('SAVEPOINT before_refund_insert');
  try {
    const refundRes = await client.query<Refund>(
      `INSERT INTO refunds (charge_id, amount_minor, reason, status)
       VALUES ($1, $2, $3, 'succeeded')
       RETURNING id, charge_id, amount_minor, status, reason, created_at`,
      [chargeId, amountMinor, reason ?? null],
    );
    await client.query('RELEASE SAVEPOINT before_refund_insert');
    return { status: 201, body: refundRes.rows[0]! };
  } catch (err) {
    if (pgErrorCode(err) === OVER_REFUND_SQLSTATE) {
      // Unpoison the transaction, then re-read the committed total for the body.
      await client.query('ROLLBACK TO SAVEPOINT before_refund_insert');
      const recheck = await client.query<{ already: number }>(
        `SELECT COALESCE(SUM(amount_minor), 0) AS already
         FROM refunds
         WHERE charge_id = $1 AND status IN ('succeeded', 'pending')`,
        [chargeId],
      );
      return overRefundResult(charge.amount_minor, Number(recheck.rows[0]!.already), amountMinor);
    }
    throw err;
  }
}

/** Build the standard 422 over-refund response body. */
function overRefundResult(
  chargeAmount: number,
  alreadyRefunded: number,
  requested: number,
): RefundResult {
  const err = overRefund({
    chargeAmount,
    alreadyRefunded,
    requested,
    refundable: chargeAmount - alreadyRefunded,
  });
  return {
    status: err.status,
    body: { error: { code: err.code, message: err.message, details: err.details } },
  };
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

/** Outcome of a webhook-driven status change. */
export type UpdateRefundResult =
  | { outcome: 'applied' }
  | { outcome: 'not_found' }
  /** Transition refused because it would over-refund the charge; event still acked. */
  | { outcome: 'skipped_over_refund' };

/**
 * Apply a webhook-driven status change to a refund — SAFELY.
 *
 * A `refund.updated` event can flip a refund's status, including reactivating a
 * previously `failed` refund (failed -> succeeded). Done naively (a bare UPDATE)
 * that reactivation can re-commit money that was already re-refunded elsewhere,
 * blowing past the charge amount. So we run the change under the SAME per-charge
 * lock the create path uses:
 *
 *   1. Look up the refund and `SELECT ... FOR UPDATE` its parent charge, so we
 *      are serialized against concurrent refund creation on that charge.
 *   2. If we are moving THIS refund INTO an active status (succeeded|pending),
 *      recompute what the charge's active total WOULD be with this refund counted
 *      as active. If that exceeds the charge amount, the transition is impossible
 *      to apply safely: we DO NOT apply it, log a warning, and report `skipped`.
 *      The webhook is still acknowledged (200) — the event is processed, the
 *      impossible state is simply refused, not committed.
 *   3. Otherwise apply the UPDATE. The DB trigger is the final backstop: if it
 *      fires (OR001) we treat it as a skip rather than a 500.
 *
 * Moving a refund to a non-active status (failed) only frees headroom and can
 * never over-refund, so it always applies.
 */
export async function updateRefundStatus(
  refundId: string,
  status: 'succeeded' | 'failed',
): Promise<UpdateRefundResult> {
  return withTransaction(async (client) => {
    // Find the refund and its parent charge.
    const refundRes = await client.query<{ charge_id: string; amount_minor: number; status: string }>(
      `SELECT charge_id, amount_minor, status FROM refunds WHERE id = $1`,
      [refundId],
    );
    const refund = refundRes.rows[0];
    if (!refund) return { outcome: 'not_found' };

    // Lock the parent charge so we serialize against concurrent refund creation.
    const chargeRes = await client.query<{ amount_minor: number }>(
      `SELECT amount_minor FROM charges WHERE id = $1 FOR UPDATE`,
      [refund.charge_id],
    );
    const charge = chargeRes.rows[0];
    // A refund always references an existing charge (FK), but stay defensive.
    if (!charge) return { outcome: 'not_found' };

    const movingToActive = status === 'succeeded'; // the only active target we accept
    const alreadyActive = refund.status === 'succeeded' || refund.status === 'pending';

    if (movingToActive && !alreadyActive) {
      // Reactivation: recompute the active total EXCLUDING this refund (it is not
      // active right now), then add it back. If that exceeds the charge amount the
      // money has already been re-committed elsewhere — refuse the transition.
      const sumRes = await client.query<{ others: number }>(
        `SELECT COALESCE(SUM(amount_minor), 0) AS others
         FROM refunds
         WHERE charge_id = $1 AND id <> $2 AND status IN ('succeeded', 'pending')`,
        [refund.charge_id, refundId],
      );
      const otherActive = Number(sumRes.rows[0]!.others);
      if (otherActive + refund.amount_minor > charge.amount_minor) {
        // Impossible-to-apply transition: refuse it, but treat the event as
        // processed (the caller will ack 200). This is the heart of FIX 1.
        return { outcome: 'skipped_over_refund' };
      }
    }

    // Apply the update. The trigger is the structural backstop. SAVEPOINT lets
    // us recover the transaction (and commit cleanly) if the trigger aborts it.
    await client.query('SAVEPOINT before_status_update');
    try {
      await client.query(`UPDATE refunds SET status = $2 WHERE id = $1`, [refundId, status]);
      await client.query('RELEASE SAVEPOINT before_status_update');
      return { outcome: 'applied' };
    } catch (err) {
      if (pgErrorCode(err) === OVER_REFUND_SQLSTATE) {
        // Trigger refused it; unpoison the transaction and report a skip, not 500.
        await client.query('ROLLBACK TO SAVEPOINT before_status_update');
        return { outcome: 'skipped_over_refund' };
      }
      throw err;
    }
  });
}
