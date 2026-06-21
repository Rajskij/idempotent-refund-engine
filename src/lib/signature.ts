import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stripe-style webhook signatures.
 *
 * The signed payload is `${timestamp}.${rawBody}`, HMAC-SHA256'd with the shared
 * secret. The header carries both the timestamp and the signature so the
 * verifier can recompute the exact same value:
 *
 *     t=<unix-seconds>,v1=<hex hmac>
 *
 * Binding the timestamp into the signature is what makes replay protection work:
 * an attacker can't take an old, valid body and present it with a fresh
 * timestamp, because changing the timestamp changes the signature.
 */

/** Build the `stripe-signature` header value for `rawBody` at `timestamp` (unix seconds). */
export function sign(rawBody: string, secret: string, timestamp: number): string {
  const signature = computeSignature(rawBody, secret, timestamp);
  return `t=${timestamp},v1=${signature}`;
}

/**
 * Verify a `stripe-signature` header against `rawBody`.
 *
 * Returns true only if:
 *  - the header parses and contains a timestamp and at least one v1 signature;
 *  - the timestamp is within `toleranceSec` of now (rejects replays of old events);
 *  - a constant-time compare matches the recomputed signature.
 *
 * The compare is constant-time (`timingSafeEqual`) so we don't leak how many
 * leading bytes were correct via response timing.
 */
export function verify(
  rawBody: string,
  header: string | undefined,
  secret: string,
  toleranceSec = 300,
): boolean {
  if (!header) return false;

  const parsed = parseHeader(header);
  if (parsed === null) return false;

  const { timestamp, signatures } = parsed;

  // Reject events whose timestamp is too far from now in either direction.
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > toleranceSec) return false;

  const expected = computeSignature(rawBody, secret, timestamp);
  // A header may legitimately carry multiple v1 signatures (key rotation); accept
  // if any one matches. constantTimeEqual handles unequal lengths safely.
  return signatures.some((candidate) => constantTimeEqual(candidate, expected));
}

/** HMAC-SHA256 of `${timestamp}.${rawBody}`, hex-encoded. */
function computeSignature(rawBody: string, secret: string, timestamp: number): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** Parse `t=...,v1=...,v1=...`. Returns null if the timestamp or any v1 is missing. */
function parseHeader(header: string): { timestamp: number; signatures: string[] } | null {
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      const parsed = Number(value);
      if (Number.isInteger(parsed)) timestamp = parsed;
    } else if (key === 'v1') {
      signatures.push(value);
    }
  }

  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/** Length-safe constant-time hex compare. */
function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
