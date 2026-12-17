import { describe, expect, it, vi } from 'vitest';
import { recordFoundryTaskTokens, syncFoundryZoneOutcome } from './v72-engine-hooks.js';

interface Call {
  sql: string;
  params: unknown[];
}

function poolStub(options: { releaseInsertRow?: { release_id: string } | null; existingRelease?: string | null } = {}) {
  const calls: Call[] = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('INSERT INTO foundry_builds')) return { rows: [{ build_id: 'build-1' }], rowCount: 1 };
      if (sql.includes('INSERT INTO zone_releases')) {
        const row = options.releaseInsertRow === undefined ? { release_id: 'release-1' } : options.releaseInsertRow;
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('SELECT release_id FROM zone_releases')) {
        return { rows: options.existingRelease ? [{ release_id: options.existingRelease }] : [], rowCount: options.existingRelease ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    }),
  };
  return { pool, calls };
}

describe('syncFoundryZoneOutcome', () => {
  it('links the READY build to its ACTIVE release, records rounds and report, and marks the zone release', async () => {
    const { pool, calls } = poolStub();
    const report = { kind: 'LIVE_BUILD', status: 'READY', rounds: 2, smokePassed: true };

    await syncFoundryZoneOutcome(pool as never, undefined, {
      taskId: 'task-1',
      zoneId: 'zone-ext-clock',
      title: 'Clock tool',
      success: true,
      rounds: 2,
      report,
    });

    const updateBuild = calls.find((c) => c.sql.includes('UPDATE foundry_builds'));
    expect(updateBuild).toBeDefined();
    expect(updateBuild!.params[0]).toBe('build-1');
    expect(updateBuild!.params[1]).toBe('release-1');
    expect(updateBuild!.params[2]).toBe(2);
    expect(JSON.parse(String(updateBuild!.params[3]))).toEqual(report);
    const updateZone = calls.find((c) => c.sql.includes('UPDATE zones SET active_release_id'));
    expect(updateZone?.params).toEqual(['zone-ext-clock', 'release-1']);
  });

  it('reuses the existing release when the insert conflicts', async () => {
    const { pool, calls } = poolStub({ releaseInsertRow: null, existingRelease: 'release-old' });

    await syncFoundryZoneOutcome(pool as never, undefined, {
      taskId: 'task-2',
      zoneId: 'zone-ext-clock',
      title: 'Clock tool',
      success: true,
    });

    const updateBuild = calls.find((c) => c.sql.includes('UPDATE foundry_builds'));
    expect(updateBuild?.params[1]).toBe('release-old');
    expect(updateBuild?.params[2]).toBeNull();
    expect(updateBuild?.params[3]).toBeNull();
    expect(calls.find((c) => c.sql.includes('UPDATE zones SET active_release_id'))?.params).toEqual([
      'zone-ext-clock',
      'release-old',
    ]);
  });

  it('copies settled proxy model spend onto the foundry task row', async () => {
    const calls: Call[] = [];
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [{ tokens: '228697' }], rowCount: 1 };
      }),
    };
    const tokens = await recordFoundryTaskTokens(pool as never, 'task-1');
    expect(tokens).toBe(228697);
    expect(calls[0]!.sql).toContain('SUM(actual) FROM model_requests');
    expect(calls[0]!.sql).toContain("state = 'SETTLED'");
    expect(calls[0]!.params).toEqual(['task-1']);
  });

  it('does not create a release or mark a zone when the build failed', async () => {
    const { pool, calls } = poolStub();

    await syncFoundryZoneOutcome(pool as never, undefined, {
      taskId: 'task-3',
      zoneId: 'zone-ext-clock',
      title: 'Clock tool',
      success: false,
    });

    expect(calls.some((c) => c.sql.includes('INSERT INTO zone_releases'))).toBe(false);
    expect(calls.some((c) => c.sql.includes('UPDATE foundry_builds'))).toBe(false);
    expect(calls.some((c) => c.sql.includes('UPDATE zones'))).toBe(false);
  });
});
