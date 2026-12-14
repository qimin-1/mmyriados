/**
 * Duty-list enumeration is deterministic, so it is tested without a database.
 *
 * The period key is the identity of "the 18:00 run of that day": if two hosts or two
 * sweeps disagree by a millisecond, the same period is created twice or marked missed
 * spuriously. These tests pin the key to the trigger spec, not to the caller's clock.
 */
import { describe, expect, it } from 'vitest';

import { occurrencesBetween } from './expected-runs.js';

describe('occurrencesBetween', () => {
  it('enumerates daily cron instants in the owner timezone', () => {
    const from = new Date('2026-12-13T04:00:00Z'); // 12:00 Asia/Shanghai
    const to = new Date('2026-12-16T04:00:00Z');
    const out = occurrencesBetween({ kind: 'CRON', expr: '0 18 * * *' }, from, to, 'Asia/Shanghai');
    expect(out.map((d) => d.toISOString())).toEqual([
      '2026-12-13T10:00:00.000Z',
      '2026-12-14T10:00:00.000Z',
      '2026-12-15T10:00:00.000Z',
    ]);
  });

  it('ignores a malformed cron instead of inventing a schedule', () => {
    const out = occurrencesBetween(
      { kind: 'CRON', expr: 'every day at noon' },
      new Date('2026-12-13T00:00:00Z'),
      new Date('2026-12-14T00:00:00Z'),
      'Asia/Shanghai',
    );
    expect(out).toEqual([]);
  });

  it('anchors intervals on the epoch grid, so the same window yields the same keys', () => {
    const from = new Date('2026-12-13T00:00:00Z');
    const to = new Date('2026-12-13T03:00:00Z');
    const a = occurrencesBetween({ kind: 'INTERVAL', seconds: 3600 }, from, to, 'Asia/Shanghai');
    const b = occurrencesBetween(
      { kind: 'INTERVAL', seconds: 3600 },
      new Date('2026-12-13T00:30:00Z'),
      to,
      'Asia/Shanghai',
    );
    expect(a.map((d) => d.toISOString())).toEqual([
      '2026-12-13T00:00:00.000Z',
      '2026-12-13T01:00:00.000Z',
      '2026-12-13T02:00:00.000Z',
      '2026-12-13T03:00:00.000Z',
    ]);
    // The later window starts at the same grid points; it just skips the first one.
    expect(b.map((d) => d.toISOString())).toEqual([
      '2026-12-13T01:00:00.000Z',
      '2026-12-13T02:00:00.000Z',
      '2026-12-13T03:00:00.000Z',
    ]);
  });

  it('refuses an interval below the five-minute floor', () => {
    const out = occurrencesBetween(
      { kind: 'INTERVAL', seconds: 60 },
      new Date('2026-12-13T00:00:00Z'),
      new Date('2026-12-13T01:00:00Z'),
      'Asia/Shanghai',
    );
    expect(out).toEqual([]);
  });

  it('returns nothing for MANUAL triggers', () => {
    const out = occurrencesBetween(
      { kind: 'MANUAL' },
      new Date('2026-12-13T00:00:00Z'),
      new Date('2026-12-14T00:00:00Z'),
      'Asia/Shanghai',
    );
    expect(out).toEqual([]);
  });
});
