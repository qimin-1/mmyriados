import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import {
  buildScoutBrief,
  formatBriefStamp,
  promoteHorizonForClosedTask,
  recordScoutBrief,
} from './scout-brief.js';

type Row = Record<string, unknown>;

/** Routes each query by a distinctive substring; unknown SQL is a test bug. */
function fakePool(routes: ReadonlyArray<[string, Row[]]>, calls: string[] = []): Pool {
  const query = vi.fn(async (sql: string) => {
    calls.push(sql);
    const hit = routes.find(([needle]) => sql.includes(needle));
    if (!hit) throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    return { rows: hit[1] };
  });
  return { query } as unknown as Pool;
}

const COUNTER_ROUTES: ReadonlyArray<[string, Row[]]> = [
  ['perception_hot_states', [{ perception_online: '2', perception_stale: '1' }]],
  ['FROM tasks WHERE status = \'RUNNING\'', [{ tasks_running: '3', tasks_blocked: '0' }]],
  ['approval_requests', [{ approvals_pending: '1', active_campaigns: '1' }]],
  ['archive_events', [{ archive_24h: '12', depot_24h: '4' }]],
];

describe('formatBriefStamp', () => {
  it('formats in the owner timezone, not the process timezone', () => {
    // 01:30 UTC is 09:30 in Shanghai.
    expect(formatBriefStamp(new Date('2026-12-09T01:30:00Z'), 'Asia/Shanghai')).toBe(
      '2026-12-09 09:30',
    );
  });

  it('falls back to UTC instead of throwing on a bad timezone', () => {
    expect(formatBriefStamp(new Date('2026-12-09T01:30:00Z'), 'Not/AZone')).toBe(
      '2026-12-09 01:30 UTC',
    );
  });
});

describe('buildScoutBrief', () => {
  it('reports live counters and omits the worst zone when nothing is blocked', async () => {
    const brief = await buildScoutBrief(fakePool(COUNTER_ROUTES), {
      now: new Date('2026-12-09T01:30:00Z'),
      ownerTimezone: 'Asia/Shanghai',
    });

    expect(brief.stats).toMatchObject({
      perceptionOnline: 2,
      perceptionStale: 1,
      tasksRunning: 3,
      tasksBlocked: 0,
      approvalsPending: 1,
      archiveEvents24h: 12,
      depotArtifacts24h: 4,
      activeCampaigns: 1,
      worstBlockedZone: null,
    });
    expect(brief.brief).toContain('2026-12-09 09:30 (Asia/Shanghai)');
    expect(brief.brief).toContain('工单：在跑 3 · 受阻 0');
    expect(brief.brief).not.toContain('（zone.');
    // Busy town: the quiet line must not appear.
    expect(brief.brief).not.toContain('全镇无事');
  });

  it('asks the worst-blocked-zone query only when something is blocked', async () => {
    const calls: string[] = [];
    const routes: ReadonlyArray<[string, Row[]]> = [
      ['perception_hot_states', [{ perception_online: '0', perception_stale: '0' }]],
      ['FROM tasks WHERE status = \'RUNNING\'', [{ tasks_running: '1', tasks_blocked: '2' }]],
      ['GROUP BY target_zone_id', [{ target_zone_id: 'zone.foundry' }]],
      ['approval_requests', [{ approvals_pending: '0', active_campaigns: '0' }]],
      ['archive_events', [{ archive_24h: '0', depot_24h: '0' }]],
    ];

    const brief = await buildScoutBrief(fakePool(routes, calls), {
      now: new Date('2026-12-09T01:30:00Z'),
      ownerTimezone: 'Asia/Shanghai',
    });

    expect(brief.stats.worstBlockedZone).toBe('zone.foundry');
    expect(brief.brief).toContain('受阻 2（zone.foundry）');
    expect(calls.some((sql) => sql.includes('GROUP BY target_zone_id'))).toBe(true);
  });

  it('says the town is quiet when every counter is zero', async () => {
    const routes: ReadonlyArray<[string, Row[]]> = [
      ['perception_hot_states', [{ perception_online: '0', perception_stale: '0' }]],
      ['FROM tasks WHERE status = \'RUNNING\'', [{ tasks_running: '0', tasks_blocked: '0' }]],
      ['approval_requests', [{ approvals_pending: '0', active_campaigns: '0' }]],
      ['archive_events', [{ archive_24h: '0', depot_24h: '0' }]],
    ];

    const brief = await buildScoutBrief(fakePool(routes), {
      now: new Date('2026-12-09T01:30:00Z'),
      ownerTimezone: 'Asia/Shanghai',
    });

    expect(brief.brief).toContain('全镇无事');
  });
});

describe('recordScoutBrief', () => {
  it('passes the brief as a bound parameter and returns the new roll count', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, ...(params ? { params } : {}) });
        if (sql.includes('INSERT INTO strategic_horizons')) {
          return { rows: [{ roll_count: '7', last_scout_brief: String(params?.[2] ?? '') }] };
        }
        const hit = COUNTER_ROUTES.find(([needle]) => sql.includes(needle));
        if (!hit) throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
        return { rows: hit[1] };
      }),
    } as unknown as Pool;

    const recorded = await recordScoutBrief(pool, {
      now: new Date('2026-12-09T01:30:00Z'),
      ownerTimezone: 'Asia/Shanghai',
    });

    expect(recorded.rollCount).toBe(7);
    const insert = calls.find((c) => c.sql.includes('INSERT INTO strategic_horizons'));
    expect(insert?.params?.[0]).toBe('town');
    expect(insert?.params?.[1]).toBe('mayor');
    expect(String(insert?.params?.[2])).toContain('【现场摸底简报】');
  });
});

describe('promoteHorizonForClosedTask', () => {
  it('does not promote when no horizon names the task', async () => {
    const pool = fakePool([['FROM strategic_horizons', []]]);
    const outcome = await promoteHorizonForClosedTask(pool, '11111111-2222-3333-4444-555555555555');
    expect(outcome.promoted).toBe(false);
    expect(outcome.reason).toContain('no horizon');
  });

  it('refuses to erase H1 when H2 staged nothing', async () => {
    const pool = fakePool([
      [
        'FROM strategic_horizons',
        [{ scope_type: 'GLOBAL_TOWN', scope_id: 'town', h2_next_ready_json: {} }],
      ],
    ]);
    const outcome = await promoteHorizonForClosedTask(pool, '11111111-2222-3333-4444-555555555555');
    expect(outcome.promoted).toBe(false);
    expect(outcome.scopeId).toBe('town');
    expect(outcome.reason).toContain('H2 is empty');
  });
});