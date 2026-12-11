/**
 * Re-seeds the life pulses when the baseline they are built from changes.
 *
 * `seedLifePulses` reads `pulse.daily_baseline_times` and `global.owner_timezone` and
 * writes `agent_schedules` rows from them. The rows outlive the config value, so an
 * owner editing either one through `PATCH /api/config` or the `update_town_config` tool
 * saw the old times until the service restarted — the config was written, the schedules
 * were not rebuilt.
 *
 * Only these two keys trigger a re-seed. Every other config write would rewrite the
 * schedule table for nothing, and `seedLifePulses` is not free: it runs an eligibility
 * query and may retire rows.
 *
 * Lives outside `index.ts` because that file sits at the 800-line rail.
 */
import type { Pool } from 'pg';
import type { AutonomousChronoEngine } from '@ai-town/kernel-core';

import { seedLifePulses } from './life-pulses.js';

/** The two keys whose change invalidates the schedules. */
export const PULSE_KEYS = ['pulse.daily_baseline_times', 'global.owner_timezone'] as const;

export interface PulseReseedDeps {
  readonly pool: Pool;
  readonly chrono: Pick<AutonomousChronoEngine, 'ensureBaselineLifePulses'>;
  /** Reads one config key; the caller owns the store and its typing. */
  readonly readConfig: (key: string) => Promise<unknown>;
  /** Where a human-readable outcome goes (a log line, a test recorder). */
  readonly report: (message: string) => void;
  /** Where the visual frame goes; the caller owns the hub and its channel. */
  readonly publish: (frame: { key: string; schedules: number; disabled: number }) => void;
}

/**
 * Seeds the pulses once and keeps them in step with their baseline.
 *
 * The two halves belong together: the boot seed builds the rows, the subscription
 * rebuilds them when `pulse.daily_baseline_times` or `global.owner_timezone` changes.
 * Kept as one call so `index.ts` — which sits at the 800-line rail — reads as a list of
 * steps rather than carrying their bodies.
 *
 * A failure in either half is reported and swallowed: the town still serves requests,
 * and the next boot starts from whatever the config now says.
 */
export async function installPulseSchedules(
  store: {
    onPatched(listener: (key: string) => void): () => void;
  },
  deps: PulseReseedDeps,
): Promise<() => void> {
  try {
    const first = await seedLifePulses({
      pool: deps.pool,
      chrono: deps.chrono,
      getConfig: deps.readConfig,
    });
    deps.report(
      `life pulses: ${first.eligibleAgents} eligible agent(s), ${first.schedules} schedule(s)`,
    );
  } catch (err) {
    deps.report(`life pulse seeding failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return subscribePulseReseed(store, deps);
}

/**
 * Wires the re-seed onto a config store's write notifications.
 *
 * Returns the unsubscribe function the store hands back, so a shutdown can drop it
 * rather than leave a listener pointing at a closed pool.
 */
export function subscribePulseReseed(
  store: { onPatched(listener: (key: string) => void): () => void },
  deps: PulseReseedDeps,
): () => void {
  return store.onPatched((key) => {
    if (!(PULSE_KEYS as readonly string[]).includes(key)) return;
    void seedLifePulses({ pool: deps.pool, chrono: deps.chrono, getConfig: deps.readConfig })
      .then((out) => {
        deps.report(
          `pulses re-seeded after ${key}: ${out.schedules} schedule(s), ` +
            `${out.disabledPulses} retired`,
        );
        deps.publish({ key, schedules: out.schedules, disabled: out.disabledPulses });
      })
      .catch((err: unknown) => {
        // A failed re-seed must not take the config write with it: the new value is
        // already stored, and the next boot starts from it.
        deps.report(`pulse re-seed failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  });
}
