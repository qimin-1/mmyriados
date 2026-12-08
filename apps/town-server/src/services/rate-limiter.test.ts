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

  it('takes the hop nearest to us when the header is a chain', () => {
    // Each proxy appends the address it received the request from, so the
    // right-most entry was written by the proxy closest to the server.
    // Everything to its left arrived in the original request and is caller
    // controlled.
    const request = {
      ip: '10.1.2.3',
      headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1, 10.0.0.2' },
    };
    expect(clientIpFor(request, true)).toBe('10.0.0.2');
  });

  it('is not fooled by a client that prepends a fresh fake origin per attempt', () => {
    // The attack this guards against: the attacker sends
    // `X-Forwarded-For: <random>` and the proxy appends the real peer. Reading
    // the left-most value would hand the limiter a brand-new identity on every
    // request, so the budget would never be spent.
    const attacker = (fakeOrigin: string) => ({
      ip: '10.1.2.3',
      headers: { 'x-forwarded-for': `${fakeOrigin}, 203.0.113.7` },
    });
    expect(clientIpFor(attacker('198.51.100.1'), true)).toBe('203.0.113.7');
    expect(clientIpFor(attacker('198.51.100.2'), true)).toBe('203.0.113.7');
  });

  it('falls back to X-Real-IP when no forwarded chain is present', () => {
    const request = { ip: '10.1.2.3', headers: { 'x-real-ip': '203.0.113.9' } };
    expect(clientIpFor(request, true)).toBe('203.0.113.9');
    // Still ignored when the caller has not opted into trusting a proxy.
    expect(clientIpFor(request, false)).toBe('10.1.2.3');
  });
});
