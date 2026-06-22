# Idempotent Refund Engine

[![CI](https://github.com/Rajskij/idempotent-refund-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/Rajskij/idempotent-refund-engine/actions/workflows/ci.yml)

A small payments refund service built around one guarantee: the sum of a charge's active refunds never exceeds the amount charged, even under retries, duplicate webhooks, and concurrent requests. It's a reference implementation. The interesting part is the correctness model below.

## The failure modes it addresses

Refunds are a common source of money-losing bugs:

- **Cumulative over-refund.** A $100 charge is refunded $30, then $40, then $50. Each request is valid on its own. Together they return $120.
- **Retries and duplicate webhooks.** Networks time out and providers redeliver events, so the same refund request can arrive more than once.
- **Concurrency.** Two refunds for the same charge run at once, both read the same prior total, and both pass a check that should have rejected one.

## The guarantee

> The sum of a charge's `succeeded` and `pending` refunds is always ≤ the charge amount.

It's enforced in two layers.

### Application: a row lock per charge

Each refund runs in one transaction that first takes `SELECT ... FOR UPDATE` on the parent charge. That lock serializes the refunds for a charge, so each one reads the running total only after the previous one commits. Different charges lock different rows and run in parallel, so the serialization is per-charge, not global.

```
BEGIN
SELECT charge FOR UPDATE       -- serialize refunds for this charge
(idempotency replay check)
SELECT SUM(active refunds)
if total + amount > charge -> 422
INSERT refund
store idempotency response
COMMIT
```

### Database: a trigger backstop

A trigger on `refunds` recomputes the active total on every insert or update and rejects the write if it would exceed the charge. Now the invariant holds no matter which path writes: the API, a webhook, or a stray `psql` session. The application lock gives the clean error and the ordering. The trigger makes the guarantee structural instead of a convention two code paths have to remember.

## Idempotency

Send an `Idempotency-Key` header. The first response for a key is stored and replayed on any later request with the same key, including non-success responses. This is how Stripe's idempotency keys behave. A retry after a `422` replays the `422`. A retry after a `404` replays the `404`, instead of re-evaluating and maybe returning a different result. The same key with a different request body returns `409`.

## Webhooks

Incoming webhooks are HMAC-verified against the raw request bytes (re-serializing the JSON would change the signature), with a timestamp tolerance. Each `event_id` is recorded once, so a redelivered event is acknowledged but not reprocessed. A `refund.updated` event that would reactivate a refund into an over-refunded state is refused instead of applied. It's the same invariant the create path enforces.

## API

| Method | Route | Notes |
|---|---|---|
| `POST` | `/charges` | `{ amountMinor, currency? }`, amounts are integer minor units (cents) |
| `GET` | `/charges/:id` | charge with its refunds, `amountRefunded`, `refundable` |
| `POST` | `/charges/:id/refunds` | `{ amountMinor, reason? }` + optional `Idempotency-Key` header |
| `POST` | `/webhooks/stripe` | HMAC-signed, de-duplicated by event id |
| `GET` | `/health`, `/ready` | liveness, readiness (`SELECT 1`) |

```bash
# create a $100 charge
curl -s localhost:3000/charges -H 'content-type: application/json' \
  -d '{"amountMinor":10000,"currency":"usd"}'

# refund $30, safe to retry with the same key
curl -s localhost:3000/charges/$ID/refunds \
  -H 'content-type: application/json' -H 'idempotency-key: rfnd_abc' \
  -d '{"amountMinor":3000}'
```

## Testing

The suite runs against a real Postgres, no mocks, and covers the cases above:

- 20 concurrent refunds of $10 on a $100 charge: exactly 10 succeed, 10 return `422`, and the stored total is exactly $100.
- A property test ([fast-check](https://github.com/dubzzz/fast-check)) runs hundreds of random sequences (partial refunds, shared-key retries, and webhook status flips including `failed -> succeeded`) and asserts the invariant holds after every step.
- Idempotency replay (including cached `422`/`404`), the over-refund boundary (`==` succeeds, `+1` fails), failed-refund headroom recovery, and webhook signature tolerance.

CI runs typecheck, lint, and the full suite against a `postgres:16` service container on every push.

```
Test Files  6 passed (6)
     Tests  24 passed (24)
```

## Load

`npm run bench` drives sustained concurrent refunds at a small set of charges so the per-charge lock genuinely contends, then audits every charge for an over-refund. On a local machine (Docker Postgres, 50 connections, 10s):

| Metric | Value |
|---|---|
| Throughput | ~1,550 req/s |
| Latency p50 | 32 ms |
| Latency p99 | 50 ms |
| Over-refund attempts rejected | 7,242 |
| **Over-refunds** | **0** |

Throughput and latency depend on the machine. The point is the last row: the invariant holds under real contention, not just in unit tests.

## Run it

With Node:

```bash
docker compose up -d db        # Postgres on :5433
npm install
cp .env.example .env
npm run migrate                # apply db/schema.sql (tables + trigger)
npm test                       # runs against the running Postgres
npm run dev                    # API on :3000
```

Or the whole stack in Docker, one command (API plus Postgres, migrations run on start):

```bash
docker compose up --build      # API on :3000
```

## Design notes

- **Integer minor units, never floats.** Amounts are `BIGINT` cents end to end. A `pg` type parser keeps them as numbers so arithmetic doesn't silently string-concatenate.
- **Raw SQL where it matters.** The `FOR UPDATE` lock, the idempotency upsert, and the trigger are plain SQL, not hidden behind an ORM.
- **One transaction per decision.** The over-refund check and the insert are atomic, so there's no window for a second request to read a stale total.
- **Failed refunds free their amount.** Only `succeeded` and `pending` refunds count toward the cap, so a failed provider refund restores headroom.
- **Bounded pool with `statement_timeout` and `lock_timeout`,** so a stuck lock fails fast with a clean error instead of hanging the pool.
- **Graceful shutdown** drains in-flight requests and closes the pool on `SIGTERM`/`SIGINT`.

## Stack

TypeScript, Fastify, PostgreSQL (`pg`), Zod, Vitest, fast-check, Docker.

## License

MIT
