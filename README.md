# Idempotent Refund Engine

A small payments service that **never over-refunds** — and stays correct under retries, duplicate webhooks, and concurrent requests. It's a focused reference implementation of the refund-correctness problem that bites real payment integrations.

> Money in, money out, exactly once. The hard part isn't issuing a refund — it's issuing it *once* and never returning more than was charged, even when the network, the provider, and your own load balancer all conspire to call you twice.

## The problem

Refund code is where naive payment integrations quietly lose money. Three failure modes, all common in production:

1. **Cumulative over-refund.** A $100 charge is refunded $30, then $40, then someone issues $50. The first two are fine ($70); the third would return $120 on a $100 charge. Each request looks valid on its own.
2. **Retries & duplicate webhooks.** Networks time out and payment providers deliver the same webhook more than once. A refund handler without idempotency happily applies the same $30 twice.
3. **Concurrency.** Two refund requests for the same charge run at the same time, both read the same "already refunded" total, and both pass a check that should have rejected one of them.

## The guarantee

> **Invariant:** the sum of a charge's non-failed refunds is always ≤ the charge amount — under any number of concurrent or duplicated requests.

It holds atomically, not by hope. Here's how each failure mode is closed:

### Over-refund & concurrency → a row lock on the parent charge

Every refund runs inside one transaction that first takes `SELECT ... FOR UPDATE` on the parent charge row. That single lock serializes all refunds **for that charge**: concurrent attempts queue, and each one reads the running total only after the previous has committed. Refunds for *different* charges lock different rows and run in parallel, so the serialization is per-charge, not a global bottleneck.

```
POST /charges/:id/refunds
        │
        ▼
  BEGIN
  SELECT charge FOR UPDATE         ← serialization point (one lock per charge)
  (idempotency replay check)
  SELECT SUM(active refunds)       ← running total, can't be stale
  if total + amount > charge → 422 Over-refund
  INSERT refund
  store idempotency response
  COMMIT
```

### Retries → idempotency keys

Send an `Idempotency-Key` header. The first request stores its response keyed by that key; any retry with the **same key and same body replays the stored response** instead of creating a second refund. The same key with a *different* body is a `409 Conflict` — that's a client bug, not a silent double-charge.

### Duplicate webhooks → event de-duplication + signature verification

Incoming webhooks are HMAC-verified against the **raw request bytes** (re-serializing JSON would change whitespace and break the signature), with a timestamp tolerance to blunt replay. Each `event_id` is recorded once via `INSERT ... ON CONFLICT DO NOTHING`; a redelivered event is acknowledged but never reprocessed.

## API

| Method | Route | Notes |
|---|---|---|
| `POST` | `/charges` | `{ amountMinor, currency? }` — amounts are integer minor units (cents) |
| `GET` | `/charges/:id` | returns the charge, its refunds, `amountRefunded`, and `refundable` |
| `POST` | `/charges/:id/refunds` | `{ amountMinor, reason? }` + optional `Idempotency-Key` header |
| `POST` | `/webhooks/stripe` | HMAC-signed, de-duplicated by event id |

```bash
# create a $100 charge
curl -s localhost:3000/charges -H 'content-type: application/json' \
  -d '{"amountMinor":10000,"currency":"usd"}'

# refund $30, safely retryable with the same key
curl -s localhost:3000/charges/$ID/refunds \
  -H 'content-type: application/json' -H 'idempotency-key: rfnd_abc' \
  -d '{"amountMinor":3000}'
```

## Correctness is tested, not claimed

The invariant is the product, so it's pinned down by tests that exercise the real database — including genuine parallelism, not mocks:

- **Concurrency:** fire **20 refunds of $10 in parallel** at a $100 charge → exactly **10 succeed, 10 return `422`**, and the stored total is **exactly $100** — never a cent more.
- **Idempotency under load:** **25 parallel refunds sharing one key** → exactly **one** refund row is created; every response carries the same refund id.
- **Cumulative limit:** sequential partial refunds sum correctly and the first one that would exceed the charge is rejected with the remaining `refundable`.
- **Conflict:** the same key with a different amount → `409`.
- **Webhooks:** a forged-but-valid signature updates status; a tampered or missing signature → `400`; a redelivered event id is acknowledged without reprocessing.

```
✓ test/refunds.test.ts      (5 tests)
✓ test/concurrency.test.ts  (2 tests)
✓ test/webhooks.test.ts     (3 tests)

Test Files  3 passed (3)
     Tests  10 passed (10)
```

## Run it

```bash
docker compose up -d db        # Postgres on :5433
npm install
cp .env.example .env
npm run migrate                # apply db/schema.sql
npm test                       # spins the suite against real Postgres
npm run dev                    # start the API on :3000
```

## Design notes

- **Integer minor units, never floats.** Amounts are `BIGINT` cents end to end; a `pg` type parser keeps them as JS numbers so arithmetic never silently string-concatenates.
- **Raw SQL on purpose.** The locking (`FOR UPDATE`) and the idempotency upsert (`ON CONFLICT`) are the whole point, so they're written in plain SQL rather than hidden behind an ORM.
- **One transaction per decision.** The over-refund check and the insert are atomic — there's no window where a second request can read a stale total.
- **Failed refunds free their amount.** Only `succeeded`/`pending` refunds count toward the cap, so a `failed` provider refund correctly restores headroom.

## Stack

TypeScript · Fastify · PostgreSQL (`pg`) · Zod · Vitest · Docker

## License

MIT
