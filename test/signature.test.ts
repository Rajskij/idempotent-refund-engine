import { describe, expect, it } from 'vitest';
import { sign, verify } from '../src/lib/signature';

const SECRET = 'whsec_test';
const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('webhook signature', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'refund.updated', data: {} });

  it('accepts a valid signature within the tolerance window', () => {
    const header = sign(body, SECRET, nowSec());
    expect(verify(body, header, SECRET)).toBe(true);
  });

  it('rejects a signature over a different body (tamper)', () => {
    const header = sign(body, SECRET, nowSec());
    expect(verify(body + 'x', header, SECRET)).toBe(false);
  });

  it('rejects a signature computed with a different secret', () => {
    const header = sign(body, 'other_secret', nowSec());
    expect(verify(body, header, SECRET)).toBe(false);
  });

  it('rejects an EXPIRED timestamp (too old) but accepts one inside the window', () => {
    // 301s old with default 300s tolerance -> rejected.
    const expired = sign(body, SECRET, nowSec() - 301);
    expect(verify(body, expired, SECRET)).toBe(false);

    // 299s old -> still inside the window.
    const fresh = sign(body, SECRET, nowSec() - 299);
    expect(verify(body, fresh, SECRET)).toBe(true);
  });

  it('rejects a FUTURE timestamp beyond tolerance but accepts one inside it', () => {
    // A clock-skewed-forward timestamp 301s in the future -> rejected.
    const future = sign(body, SECRET, nowSec() + 301);
    expect(verify(body, future, SECRET)).toBe(false);

    // 299s ahead -> accepted (allows for modest clock skew).
    const slight = sign(body, SECRET, nowSec() + 299);
    expect(verify(body, slight, SECRET)).toBe(true);
  });

  it('honors a custom tolerance argument', () => {
    const old = sign(body, SECRET, nowSec() - 120);
    // 120s old is rejected with a 60s tolerance...
    expect(verify(body, old, SECRET, 60)).toBe(false);
    // ...and accepted with a 300s tolerance.
    expect(verify(body, old, SECRET, 300)).toBe(true);
  });

  it('rejects a missing or malformed header', () => {
    expect(verify(body, undefined, SECRET)).toBe(false);
    expect(verify(body, '', SECRET)).toBe(false);
    // No v1 component.
    expect(verify(body, `t=${nowSec()}`, SECRET)).toBe(false);
    // No timestamp component.
    expect(verify(body, 'v1=deadbeef', SECRET)).toBe(false);
    // Non-integer timestamp.
    expect(verify(body, `t=abc,v1=deadbeef`, SECRET)).toBe(false);
  });

  it('accepts when ANY of several v1 signatures matches (key rotation)', () => {
    const ts = nowSec();
    const valid = sign(body, SECRET, ts); // "t=...,v1=<good>"
    const good = valid.slice(valid.indexOf('v1='));
    // Header carrying a bogus signature AND the good one.
    const header = `t=${ts},v1=00000000,${good}`;
    expect(verify(body, header, SECRET)).toBe(true);
  });
});
