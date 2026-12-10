/**
 * P1-10: the daily audit fires on its configured hour, once a day, in the owner's
 * timezone — and a failure in one half does not stop the other.
 *
 * `SelfHealingService.auditSweep` and the depot prune were both implemented and both
 * unreachable without a manual REST call, so on a server nobody pokes the finished
 * event backlog grew without bound and temporary uploads were never removed.
 *
 * The clock is injected, so these tests state an hour rather than waiting for one.
 */
import { describe, expect, it, vi } from 'vitest';
import { MaintenanceTicker } from './maintenance-ticker.js';

function configStore(values: Record<string, unknown>) {
  return {
    getValue: vi.fn(async (key: string) => values[key]),
  } as never;
}

function wsHub() {
  const visual: Array<{ kind: string; frame: Record<string, unknown> }> = [];
  const alerts: Array<{ kind: string; frame: Record<string, unknown> }> = [];
  return {
    visual,
    alerts,
    hub: {
      publishVisual(kind: string, frame: Record<string, unknown>): void {
        visual.push({ kind, frame });
      },
      publishAlert(kind: string, frame: Record<string, unknown>): void {
        alerts.push({ kind, frame });
      },
    },
  };
}

/** Builds a ticker wired to the audit hooks only. */
function tickerAt(
  instant: Date,
  options: {
    cron?: string;
    reviewEnabled?: boolean;
    sweep?: () => Promise<{ eventsPruned: number; leasesPruned: number; timersPaused: number }>;
    prune?: () => Promise<number>;
    review?: () => Promise<{ ok: boolean; summary: string }>;
  } = {},
) {
  const ws = wsHub();
  const values: Record<string, unknown> = {
    'audit.daily_cron': options.cron ?? '0 4 * * *',
    'audit.ai_review_enabled': options.reviewEnabled ?? true,
    'im.digest_enabled': false,
  };
  const ticker = new MaintenanceTicker({
    pool: { query: async () => ({ rows: [] }) } as never,
    imNotifier: { sendDigest: async () => ({ delivered: false }) } as never,
    wsHub: ws.hub as never,
    configStore: configStore(values),
    ownerTimezone: 'Asia/Shanghai',
    tickIntervalMs: 60_000,
    now: () => instant,
    ...(options.sweep ? { runAuditSweep: options.sweep } : {}),
    ...(options.prune ? { pruneDepot: options.prune } : {}),
    ...(options.review ? { runPromptAudit: options.review } : {}),
  });
  return { ticker, ws };
}

describe('P1-10 daily audit', () => {
  it('does nothing before the configured hour', async () => {
    const sweep = vi.fn(async () => ({ eventsPruned: 0, leasesPruned: 0, timersPaused: 0 }));
    // 03:00 owner-local is before 04:00.
    const { ticker, ws } = tickerAt(new Date('2026-12-10T03:00:00+08:00'), { sweep });
    await ticker.tick();

    expect(sweep).not.toHaveBeenCalled();
    expect(ws.visual.some((v) => v.kind === 'DAILY_AUDIT_COMPLETE')).toBe(false);
  });

  it('runs at the configured hour and reports what it cleaned', async () => {
    const sweep = vi.fn(async () => ({ eventsPruned: 12, leasesPruned: 3, timersPaused: 1 }));
    const prune = vi.fn(async () => 4);
    const review = vi.fn(async () => ({ ok: true, summary: 'prompts look fine' }));
    const { ticker, ws } = tickerAt(new Date('2026-12-10T04:00:00+08:00'), {
      sweep,
      prune,
      review,
    });
    await ticker.tick();

    expect(sweep).toHaveBeenCalledOnce();
    expect(prune).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledOnce();

    const frame = ws.visual.find((v) => v.kind === 'DAILY_AUDIT_COMPLETE')?.frame;
    expect(frame).toMatchObject({ eventsPruned: 12, leasesPruned: 3, timersPaused: 1, depotPruned: 4 });
  });

  it('honours a different configured hour', async () => {
    const sweep = vi.fn(async () => ({ eventsPruned: 1, leasesPruned: 0, timersPaused: 0 }));
    // 02:00 configured to run at 02; the test instant is 03:00, so it is due.
    const { ticker } = tickerAt(new Date('2026-12-10T03:00:00+08:00'), {
      cron: '0 2 * * *',
      sweep,
    });
    await ticker.tick();
    expect(sweep).toHaveBeenCalledOnce();
  });

  it('runs only once per local day', async () => {
    const sweep = vi.fn(async () => ({ eventsPruned: 0, leasesPruned: 0, timersPaused: 0 }));
    const { ticker } = tickerAt(new Date('2026-12-10T05:00:00+08:00'), { sweep });
    await ticker.tick();
    await ticker.tick();
    await ticker.tick();
    expect(sweep).toHaveBeenCalledOnce();
  });

  it('skips the token-spending review when it is switched off, but still sweeps', async () => {
    const sweep = vi.fn(async () => ({ eventsPruned: 2, leasesPruned: 0, timersPaused: 0 }));
    const review = vi.fn(async () => ({ ok: true, summary: 'x' }));
    const { ticker } = tickerAt(new Date('2026-12-10T04:30:00+08:00'), {
      sweep,
      review,
      reviewEnabled: false,
    });
    await ticker.tick();

    expect(sweep).toHaveBeenCalledOnce();
    expect(review).not.toHaveBeenCalled();
  });

  it('a sweep failure is reported and does not stop the depot prune', async () => {
    const sweep = vi.fn(async () => {
      throw new Error('pg down');
    });
    const prune = vi.fn(async () => 2);
    const { ticker, ws } = tickerAt(new Date('2026-12-10T04:10:00+08:00'), { sweep, prune });
    await ticker.tick();

    expect(prune).toHaveBeenCalledOnce();
    expect(ws.alerts.some((a) => String(a.frame['reason']).includes('pg down'))).toBe(true);
  });

  it('a prune failure is swallowed: the files stay and the next run retries', async () => {
    const prune = vi.fn(async () => {
      throw new Error('ebusy');
    });
    const sweep = vi.fn(async () => ({ eventsPruned: 0, leasesPruned: 0, timersPaused: 0 }));
    const { ticker } = tickerAt(new Date('2026-12-10T04:10:00+08:00'), { sweep, prune });
    await expect(ticker.tick()).resolves.toBeUndefined();
  });
});
