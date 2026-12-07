import { describe, expect, it } from 'vitest';
import { IpFailureRateLimiter, clientIpFor } from './rate-limiter.js';

/**
 * Only failures count, so the tests drive `recordFailure` directly. The property
 * that matters is "15 failures block, 14 do not, and success clears the slate".
 */

function makeLimiter(nowRef: { t: number }) {
  return new IpFailureRateLimiter({
    maxFailures: 15,
    windowMs: 60_000,
    now: () => nowRef.t,
  });
}

describe('IpFailureRateLimiter', () => {
  it('allows up to the failure budget, then refuses with Retry-After', () => {
    const nowRef = { t: 1_000_000 };
    const limiter = makeLimiter(nowRef);

    for (let i = 0; i < 15; i += 1) {
      expect(limiter.check('1.2.3.4').allowed).toBe(true);
      limiter.recordFailure('1.2.3.4');
    }

    const denied = limiter.check('1.2.3.4');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSec).toBeGreaterThan(0);
    expect(denied.retryAfterSec).toBeLessThanOrEqual(60);
  });

  it('keeps separate budgets per address', () => {
    const nowRef = { t: 1_000_000 };
    const limiter = makeLimiter(nowRef);

    for (let i = 0; i < 15; i += 1) limiter.recordFailure('1.2.3.4');

    expect(limiter.check('1.2.3.4').allowed).toBe(false);
    // A different client is unaffected; this is the property that stops one
    // attacker from locking the owner out.
    expect(limiter.check('5.6.7.8').allowed).toBe(true);
  });

  it('frees the budget once the window slides past', () => {
    const nowRef = { t: 1_000_000 };
    const limiter = makeLimiter(nowRef);

    for (let i = 0; i < 15; i += 1) limiter.recordFailure('1.2.3.4');
    expect(limiter.check('1.2.3.4').allowed).toBe(false);

    nowRef.t += 61_000;
    expect(limiter.check('1.2.3.4').allowed).toBe(true);
  });

  it('clears the history on success', () => {
    const nowRef = { t: 1_000_000 };
    const limiter = makeLimiter(nowRef);

    for (let i = 0; i < 14; i += 1) limiter.recordFailure('1.2.3.4');
    limiter.recordSuccess('1.2.3.4');

    // With the slate clean, the next 14 are allowed again.
    for (let i = 0; i < 14; i += 1) {
      expect(limiter.check('1.2.3.4').allowed).toBe(true);
      limiter.recordFailure('1.2.3.4');
    }
  });

  it('bounds memory when many addresses are seen', () => {
    const nowRef = { t: 1_000_000 };
    const limiter = new IpFailureRateLimiter({
      maxTrackedIps: 10,
      now: () => nowRef.t,
    });

    for (let i = 0; i < 200; i += 1) {
      limiter.recordFailure(`10.0.0.${i}`);
    }
    expect(limiter.size()).toBeLessThanOrEqual(10);
  });
});

describe('clientIpFor', () => {
  it('uses the socket address by default', () => {
    expect(clientIpFor({ ip: '10.1.2.3', headers: {} }, false)).toBe('10.1.2.3');
  });

  it('ignores a spoofed X-Forwarded-For unless the proxy is trusted', () => {
    const request = { ip: '10.1.2.3', headers: { 'x-forwarded-for': '9.9.9.9' } };
    expect(clientIpFor(request, false)).toBe('10.1.2.3');
    expect(clientIpFor(request, true)).toBe('9.9.9.9');
  });

  it('takes the left-most entry when the header is a chain', () => {
    const request = {
      ip: '10.1.2.3',
      headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1, 10.0.0.2' },
    };
    expect(clientIpFor(request, true)).toBe('9.9.9.9');
  });
});
