import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { DepotNotifier } from './depot-notifier.js';

/**
 * The notifier's whole job is "announce each artifact exactly once", so these
 * tests drive `pollOnce()` directly with a stub pool: no timers, no database.
 */

interface Row {
  artifact_uri: string;
  file_name: string;
  mime_type: string;
  byte_size: number;
  producer_zone_id: string;
  created_at: Date;
}

function makeRow(uri: string, name: string, createdAt: Date): Row {
  return {
    artifact_uri: uri,
    file_name: name,
    mime_type: 'text/plain',
    byte_size: 2048,
    producer_zone_id: 'zone.depot',
    created_at: createdAt,
  };
}

function makeDeps(rows: Row[]) {
  const imCalls: Array<{ title: string; body: string; urgent: boolean }> = [];
  const alerts: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let current = rows;

  const pool = {
    query: async () => ({ rows: [...current].sort((a, b) => +b.created_at - +a.created_at) }),
  } as unknown as Pool;

  const notifier = new DepotNotifier({
    pool,
    imNotifier: {
      send: async (message: { title: string; body: string; urgent: boolean }) => {
        imCalls.push(message);
        return { delivered: 0, suppressed: 0, failed: 0 };
      },
    } as never,
    wsHub: {
      publishAlert: (type: string, payload: Record<string, unknown>) => {
        alerts.push({ type, payload });
      },
    } as never,
    scrubber: { scrub: (input: string) => input },
  });

  return { notifier, imCalls, alerts, setRows: (next: Row[]) => (current = next) };
}

describe('DepotNotifier', () => {
  it('announces each artifact once and pushes a 3D alert carrying a preview URL', async () => {
    const past = new Date('2026-12-07T08:00:00Z');
    const deps = makeDeps([
      makeRow('depot://sha256:aaa/report.csv', 'report.csv', past),
      makeRow('depot://sha256:bbb/build.log', 'build.log', new Date('2026-12-07T09:00:00Z')),
    ]);

    const first = await deps.notifier.pollOnce();
    expect(first).toBe(2);
    expect(deps.imCalls).toHaveLength(2);
    expect(deps.alerts.filter((a) => a.type === 'DEPOT_ARTIFACT_READY')).toHaveLength(2);
    /*
     * The URL has to be the route's real path — `<hash>/<file>` — not the depot URI with the
     * scheme still on it. Measured in the browser: the encoded form answered 404 and every
     * "成品" card showed a broken thumbnail.
     */
    const preview = String(deps.alerts[0]?.payload['previewUrl'] ?? '');
    expect(preview).toBe('/api/depot/file/aaa/report.csv');
    expect(preview).not.toContain('depot://');

    // Second scan: nothing new, nothing re-announced.
    const second = await deps.notifier.pollOnce();
    expect(second).toBe(0);
    expect(deps.imCalls).toHaveLength(2);
  });

  it('reports artifacts oldest-first so the owner reads them in production order', async () => {
    const older = makeRow('depot://sha256:old/first.txt', 'first.txt', new Date('2026-12-07T01:00:00Z'));
    const newer = makeRow('depot://sha256:new/second.txt', 'second.txt', new Date('2026-12-07T05:00:00Z'));
    const deps = makeDeps([newer, older]);

    await deps.notifier.pollOnce();
    expect(deps.imCalls[0]?.title).toContain('first.txt');
    expect(deps.imCalls[1]?.title).toContain('second.txt');
  });

  it('marks product announcements as non-urgent so quiet hours may hold them', async () => {
    const deps = makeDeps([
      makeRow('depot://sha256:ccc/x.txt', 'x.txt', new Date('2026-12-07T03:00:00Z')),
    ]);
    await deps.notifier.pollOnce();
    expect(deps.imCalls[0]?.urgent).toBe(false);
  });

  it('surfaces a toast instead of throwing when the query fails', async () => {
    const alerts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const notifier = new DepotNotifier({
      pool: {
        query: async () => {
          throw new Error('db down');
        },
      } as unknown as Pool,
      imNotifier: { send: async () => ({ delivered: 0, suppressed: 0, failed: 0 }) } as never,
      wsHub: {
        publishAlert: (type: string, payload: Record<string, unknown>) => {
          alerts.push({ type, payload });
        },
      } as never,
      scrubber: { scrub: (input: string) => input },
    });

    const sent = await notifier.pollOnce();
    expect(sent).toBe(0);
    expect(alerts[0]?.type).toBe('TOAST_ERROR');
  });
});
