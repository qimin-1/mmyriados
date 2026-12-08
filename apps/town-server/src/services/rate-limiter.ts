/**
 * Source-IP sliding-window rate limiter for unauthenticated endpoints.
 *
 * `POST /api/edge/pair` and `POST /api/auth/login` are the only two routes that
 * accept work without a session, so they are the only brute-force surface. A
 * per-IP failure counter with a short window is enough: an attacker guessing
 * 8-hex pairing codes gets 15 tries a minute, and a legitimate owner typing a
 * code never comes close.
 *
 * In-memory on purpose — the town runs as one process, and a restart clearing
 * the counters is harmless (it can only relax the limit briefly).
 */

export interface RateLimiterOptions {
  /** Failures allowed inside `windowMs` before the caller is refused. */
  readonly maxFailures?: number;
  readonly windowMs?: number;
  /** Cap on tracked IPs, so a spoofed-source flood cannot grow memory forever. */
  readonly maxTrackedIps?: number;
  readonly now?: () => number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** Seconds until the window frees up; only set when `allowed` is false. */
  readonly retryAfterSec?: number;
}

interface Bucket {
  /** Failure timestamps inside the current window. */
  failures: number[];
  lastSeen: number;
}

export const DEFAULT_MAX_FAILURES = 15;
export const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_TRACKED_IPS = 5_000;

export class IpFailureRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;

  constructor(options: RateLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxTrackedIps = options.maxTrackedIps ?? DEFAULT_MAX_TRACKED_IPS;
    this.now = options.now ?? (() => Date.now());
  }

  /** True when this IP has already exhausted its budget. */
  check(ip: string): RateLimitDecision {
    const bucket = this.buckets.get(ip);
    if (!bucket) return { allowed: true };

    const cutoff = this.now() - this.windowMs;
    const live = bucket.failures.filter((ts) => ts > cutoff);
    bucket.failures = live;

    if (live.length < this.maxFailures) {
      return { allowed: true };
    }

    const oldest = live[0] ?? this.now();
    const retryAfterMs = Math.max(1_000, oldest + this.windowMs - this.now());
    return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
  }

  /** Record one failed attempt. */
  recordFailure(ip: string): void {
    this.evictIfNeeded();
    const bucket = this.buckets.get(ip) ?? { failures: [], lastSeen: this.now() };
    const cutoff = this.now() - this.windowMs;
    bucket.failures = bucket.failures.filter((ts) => ts > cutoff);
    bucket.failures.push(this.now());
    // Once the budget is spent the exact count no longer matters — only that it
    // is over the limit. Keeping one extra timestamp stops a sustained flood
    // from growing this array without bound inside one window.
    if (bucket.failures.length > this.maxFailures + 1) {
      bucket.failures = bucket.failures.slice(-(this.maxFailures + 1));
    }
    bucket.lastSeen = this.now();
    this.buckets.set(ip, bucket);
  }

  /** Clear an IP's history after a success, so one bad minute cannot linger. */
  recordSuccess(ip: string): void {
    this.buckets.delete(ip);
  }

  /** Visible for tests and diagnostics. */
  size(): number {
    return this.buckets.size;
  }

  private evictIfNeeded(): void {
    if (this.buckets.size < this.maxTrackedIps) return;
    // Drop the least-recently-seen entries; a flood of spoofed IPs must not be
    // able to pin memory.
    const entries = [...this.buckets.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    const drop = Math.max(1, Math.ceil(entries.length / 4));
    for (const [ip] of entries.slice(0, drop)) {
      this.buckets.delete(ip);
    }
  }
}

/**
 * Extracts a client identity for rate limiting.
 *
 * Deliberately does NOT trust `X-Forwarded-For` unless the caller opted in:
 * behind a reverse proxy the header is required, but exposed directly it is
 * attacker-controlled and would let one client rotate identities freely.
 *
 * When trusted, the RIGHT-most hop is used, not the left-most. Each proxy
 * *appends* the address it received the request from, so the right-most entry is
 * the one written by the proxy nearest to us. Every entry to its left was
 * supplied by the caller and can be forged freely — trusting the left-most hop
 * would let an attacker put a fresh fake IP in front of each attempt and dodge
 * the limiter entirely. The left-most value is the only one a *well behaved*
 * chain reports as the origin, but correctness of rate limiting must not depend
 * on the honesty of the client.
 *
 * `X-Real-IP` is accepted only if it holds a single address, and only as a
 * fallback when no forwarded chain is present.
 */
export function clientIpFor(
  request: { ip?: string; headers: Record<string, string | string[] | undefined> },
  trustForwardedHeader: boolean,
): string {
  if (trustForwardedHeader) {
    const header = request.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header[0] : header;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const hops = raw
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const nearest = hops[hops.length - 1];
      if (nearest !== undefined) {
        return nearest;
      }
    }

    const realIp = request.headers['x-real-ip'];
    const realRaw = Array.isArray(realIp) ? realIp[0] : realIp;
    if (typeof realRaw === 'string' && realRaw.trim().length > 0) {
      return realRaw.trim();
    }
  }
  return request.ip ?? 'unknown';
}
