/**
 * Editing the pulse baseline must take effect without a restart.
 *
 * `seedLifePulses` reads `pulse.daily_baseline_times` and `global.owner_timezone` and
 * writes `agent_schedules` rows from them. The rows outlive the config value, and
 * `patchConfig` only wrote the row — so an owner editing either key through
 * `PATCH /api/config` or the `update_town_config` tool saw the old times until the
 * service restarted.
 */
import { describe, expect, it, vi } from 'vitest';

import { installPulseSchedules, PULSE_KEYS, subscribePulseReseed } from './pulse-reseed.js';

/** A store that records listeners so a test can fire a write. */
function storeWith() {
  const listeners = new Set<(key: string) => void>();
  return {
    listeners,
    store: {
      onPatched: (listener: (key: string) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    fire: (key: string) => {
      for (const listener of [...listeners]) listener(key);
    },
  };
}

/** Deps whose seeding is observable but does no work. */
function deps() {
  const reports: string[] = [];
  const frames: { key: string; schedules: number; disabled: number }[] = [];
  return {
    reports,
    frames,
    deps: {
      pool: {} as never,
      chrono: {
        ensureBaselineLifePulses: vi.fn(async () => []),
      } as never,
      readConfig: async () => undefined,
      report: (m: string) => reports.push(m),
      publish: (f: { key: string; schedules: number; disabled: number }) => frames.push(f),
    },
  };
}

describe('the pulse baseline subscription', () => {
  it('only reacts to the two keys the schedules are built from', async () => {
    const { store, fire } = storeWith();
    const d = deps();
    subscribePulseReseed(store, d.deps);

    fire('chat.default_latest_limit');
    await new Promise((r) => setTimeout(r, 10));
    // An unrelated write must not rewrite the schedule table.
    expect(d.reports).toHaveLength(0);

    fire('pulse.daily_baseline_times');
    await new Promise((r) => setTimeout(r, 10));
    expect(d.reports.length).toBeGreaterThan(0);
  });

  it('treats a timezone change as a baseline change', async () => {
    const { store, fire } = storeWith();
    const d = deps();
    subscribePulseReseed(store, d.deps);

    // The schedule times are local, so a timezone move invalidates them too — the
    // constant alone would pass even if the listener ignored it.
    expect(PULSE_KEYS).toContain('global.owner_timezone');
    fire('global.owner_timezone');
    await new Promise((r) => setTimeout(r, 10));
    expect(d.reports.length).toBeGreaterThan(0);
  });

  it('reports a seeding failure instead of throwing it at the config write', async () => {
    const { store } = storeWith();
    const d = deps();
    void d;
    const failing = {
      ...d.deps,
      pool: {
        query: vi.fn(async () => {
          throw new Error('database is down');
        }),
      } as never,
    };

    // Installing must resolve: a pulse failure cannot take the server's boot with it.
    await expect(installPulseSchedules(store, failing as never)).resolves.toBeTypeOf('function');
    expect(d.reports.some((m) => m.includes('failed'))).toBe(true);
  });

  it('returns an unsubscribe so a shutdown leaves no listener on a closed pool', () => {
    const { store, listeners } = storeWith();
    const d = deps();

    const off = subscribePulseReseed(store, d.deps);
    expect(listeners.size).toBe(1);

    off();
    expect(listeners.size).toBe(0);
  });
});
