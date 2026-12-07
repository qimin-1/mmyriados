import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { MaintenanceTicker } from './maintenance-ticker.js';

/**
 * The ticker's two duties are both "happens at most once per window", so the
 * tests drive `tick()` with an injected clock rather than waiting on timers.
 */

interface HarnessOptions {
  otpExpired?: number;
  digestEnabled?: boolean;
  now?: Date;
  failSweep?: boolean;
}

function makeHarness(opts: HarnessOptions = {}) {
  const digests: Array<{ kind: 'MORNING' | 'EVENING'; headline: string; lines: string[] }> = [];
  const alerts: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const visuals: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let quotaCalls = 0;

  const pool = {
    query: async (sql: string) => {
      if (sql.includes('otp_grant_until')) {
        if (opts.failSweep) throw new Error('sweep down');
        return { rowCount: opts.otpExpired ?? 0 };
      }
      if (sql.includes('FROM zones')) {
        return { rows: [{ online: '11', total: '12' }] };
      }
      if (sql.includes('FROM tasks')) {
        quotaCalls += 1;
        return { rows: [{ status: 'QUEUED', cnt: '2' }] };
      }
      return { rows: [{ cnt: '3' }] };
    },
  } as unknown as Pool;

  const ticker = new MaintenanceTicker({
    pool,
    imNotifier: {
      sendDigest: async (digest: {
        kind: 'MORNING' | 'EVENING';
        headline: string;
        lines: string[];
      }) => {
        digests.push(digest);
        return { delivered: 0, suppressed: 0, failed: 0, reason: 'NO_CHANNELS' };
      },
    } as never,
    wsHub: {
      publishAlert: (type: string, payload: Record<string, unknown>) => alerts.push({ type, payload }),
      publishVisual: (type: string, payload: Record<string, unknown>) =>
        visuals.push({ type, payload }),
    } as never,
    configStore: {
      getValue: async () => opts.digestEnabled ?? true,
    } as never,
    ownerTimezone: 'Asia/Shanghai',
    now: () => opts.now ?? new Date('2026-12-07T10:00:00+08:00'),
  });

  return { ticker, digests, alerts, visuals, quotaCalls: () => quotaCalls };
}

describe('MaintenanceTicker', () => {
  it('closes expired OTP grants and announces how many', async () => {
    const h = makeHarness({ otpExpired: 4 });
    await h.ticker.tick();

    expect(h.ticker.status().lastOtpSweep?.closed).toBe(4);
    expect(h.visuals.some((v) => v.type === 'OTP_GRANTS_EXPIRED')).toBe(true);
  });

  it('stays quiet when no grants were open', async () => {
    const h = makeHarness({ otpExpired: 0 });
    await h.ticker.tick();
    expect(h.visuals).toHaveLength(0);
  });

  it('sends the morning digest once and never twice on the same day', async () => {
    const h = makeHarness({ now: new Date('2026-12-07T10:00:00+08:00') });
    await h.ticker.tick();
    await h.ticker.tick();

    expect(h.digests).toHaveLength(1);
    expect(h.digests[0]?.kind).toBe('MORNING');
    expect(h.digests[0]?.lines.join(' ')).toContain('11/12 在线');
  });

  it('sends the evening digest after 21:00 local', async () => {
    const h = makeHarness({ now: new Date('2026-12-07T21:30:00+08:00') });
    await h.ticker.tick();
    expect(h.digests[0]?.kind).toBe('EVENING');
  });

  it('sends nothing before the first window opens', async () => {
    const h = makeHarness({ now: new Date('2026-12-07T07:00:00+08:00') });
    await h.ticker.tick();
    expect(h.digests).toHaveLength(0);
  });

  it('respects im.digest_enabled=false', async () => {
    const h = makeHarness({ digestEnabled: false, now: new Date('2026-12-07T10:00:00+08:00') });
    await h.ticker.tick();
    expect(h.digests).toHaveLength(0);
  });

  it('reports a toast instead of throwing when the OTP sweep fails', async () => {
    const h = makeHarness({ failSweep: true, now: new Date('2026-12-07T07:00:00+08:00') });
    await h.ticker.tick();
    expect(h.alerts[0]?.type).toBe('TOAST_ERROR');
  });
});
