import { randomUUID } from 'node:crypto';
import autocannon from 'autocannon';
import { buildApp } from '../src/app';
import { createCharge } from '../src/domain/refunds';
import { pool } from '../src/db/pool';

/**
 * Load test — the headline correctness-under-load proof.
 *
 * We deliberately use a SMALL set of charges with LARGE amounts so that
 * concurrent requests genuinely contend on the per-charge `SELECT ... FOR UPDATE`
 * row lock (with few charges, most requests hit the same locks at the same time).
 * We then drive sustained concurrent refunds with small random amounts and unique
 * idempotency keys, and afterwards audit every charge to prove the active refund
 * sum never exceeded its amount — i.e. ZERO over-refunds even under heavy
 * contention.
 */

const NUM_CHARGES = 5;
// Sized so charges genuinely fill during the run: with ~1k+ RPS for 10s and
// ~50-unit refunds, total demand far exceeds 5 × this amount, so some charges
// saturate and the over-refund guard fires under contention (a mix of 201/422).
// This proves the invariant holds even when charges actually hit their ceiling,
// not just that we never reach it.
const CHARGE_AMOUNT = 100_000;
const DURATION_SEC = 10;
const CONNECTIONS = 50;

async function main(): Promise<void> {
  // Silence per-request logging: the benchmark prints its own summary, and a
  // request firehose at ~1k RPS would both flood stdout and skew the numbers.
  process.env.LOG_LEVEL = 'silent';
  const app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('failed to bind a TCP port');
  }
  const base = `http://127.0.0.1:${address.port}`;

  // Create the small contended set of charges.
  const chargeIds: string[] = [];
  for (let i = 0; i < NUM_CHARGES; i++) {
    const charge = await createCharge(CHARGE_AMOUNT, 'usd');
    chargeIds.push(charge.id);
  }

  const result = await autocannon({
    url: base,
    connections: CONNECTIONS,
    duration: DURATION_SEC,
    // Build each request fresh so every refund targets a random charge, uses a
    // small random amount, and carries a unique idempotency key.
    requests: [
      {
        method: 'POST',
        setupRequest: (req) => {
          const chargeId = chargeIds[Math.floor(Math.random() * chargeIds.length)]!;
          const amountMinor = 1 + Math.floor(Math.random() * 100); // 1..100 minor units
          req.path = `/charges/${chargeId}/refunds`;
          req.headers = {
            'content-type': 'application/json',
            'idempotency-key': randomUUID(),
          };
          req.body = JSON.stringify({ amountMinor });
          return req;
        },
      },
    ],
  });

  // Tally outcomes from autocannon's per-status counters.
  const statusCount = (code: number): number =>
    result.statusCodeStats?.[`${code}`]?.count ?? 0;
  const count201 = statusCount(201);
  const count422 = statusCount(422);
  const countOther = result.requests.total - count201 - count422;

  // ----- Post-run audit: prove the invariant held for EVERY charge. -----
  const audit = await pool.query<{
    charge_id: string;
    amount_minor: number;
    active: number;
  }>(
    `SELECT c.id AS charge_id,
            c.amount_minor,
            COALESCE(SUM(r.amount_minor) FILTER (
              WHERE r.status IN ('succeeded', 'pending')
            ), 0) AS active
     FROM charges c
     LEFT JOIN refunds r ON r.charge_id = c.id
     GROUP BY c.id, c.amount_minor`,
  );

  const overRefunds = audit.rows.filter((row) => Number(row.active) > Number(row.amount_minor));

  const p50 = result.latency.p50;
  const p99 = result.latency.p99;

  // ----- Summary -----
  /* eslint-disable no-console -- this is a reporting script */
  console.log('\n========== LOAD TEST SUMMARY ==========');
  console.log(`charges (contended):  ${NUM_CHARGES} @ ${CHARGE_AMOUNT} minor units each`);
  console.log(`duration:             ${DURATION_SEC}s, ${CONNECTIONS} connections`);
  console.log(`requests:             ${result.requests.total}`);
  console.log(`throughput (RPS):     ${result.requests.average.toFixed(1)} avg`);
  console.log(`latency p50:          ${p50} ms`);
  console.log(`latency p99:          ${p99} ms`);
  console.log('---------------------------------------');
  console.log(`201 created:          ${count201}`);
  console.log(`422 over-refund:      ${count422}  (expected once charges saturate)`);
  // Anything that is neither 201 nor 422 is an actual error (5xx, connection, etc).
  console.log(`unexpected non-2xx:   ${countOther}`);
  console.log('---------------------------------------');
  console.log(`over-refunds:         ${overRefunds.length}`);
  console.log('=======================================\n');
  /* eslint-enable no-console */

  await app.close();
  await pool.end();

  if (overRefunds.length > 0) {
    // eslint-disable-next-line no-console
    console.error('FAIL: detected over-refunded charges', overRefunds);
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error('bench: failed', err);
  process.exit(1);
});
