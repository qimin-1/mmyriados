/**
 * Seeds the daily life pulses at boot.
 *
 * Spec 2.4 / 4.2 gives three daily pulses to the people whose job includes
 * looking around: the mayor, the scout (sentinel) and any manager with a live
 * campaign. Everyone else is woken by work, not by the clock.
 *
 * The previous seeding loop filtered by zone lifecycle alone, so all 24 residents
 * on ALWAYS_ON zones got three pulses — including worker-1 and worker-2, who have
 * nothing to survey. It also ignored `pulse.daily_baseline_times`, so editing that
 * config changed nothing: the default was passed on every boot.
 *
 * Lives outside index.ts (which sits at the 800-line rail) and returns its report
 * so the boot line stays one call.
 */
import type { Pool } from 'pg';
import type { AutonomousChronoEngine } from '@ai-town/kernel-core';

/** Roles that survey the town on a clock rather than on a task. */
const PULSE_ROLES = ['MAYOR', 'SENTINEL', 'ZONE_MANAGER'] as const;

export interface PulseSeedingDeps {
  readonly pool: Pool;
  readonly chrono: Pick<AutonomousChronoEngine, 'ensureBaselineLifePulses'>;
  /**
   * Reads a system config value; the caller owns the store.
   *
   * Typed loosely on purpose: this module only needs the two pulse keys, and a
   * narrower signature would force every caller to re-declare the whole config
   * union just to hand a reader over.
   */
  readonly getConfig: (key: string) => Promise<unknown>;
}

export interface PulseSeedingReport {
  readonly eligibleAgents: number;
  readonly schedules: number;
  /** Stale rows switched off because their agent no longer qualifies. */
  readonly disabledPulses: number;
  /** Aliases of the old over-broad rows that were deliberately left alone. */
  readonly skippedRoles: readonly string[];
}

/**
 * Creates the pulses for eligible residents.
 *
 * `ALWAYS_ON` is still required: a WARM_STANDBY zone must not be woken by its own
 * schedule, because waking it defeats the zero-cost sleep the lifecycle exists for.
 *
 * Managers are included only when they have a live campaign: a manager with no
 * campaign has nothing to roll forward, and a pulse for it would spend tokens
 * writing "nothing to report".
 */
export async function seedLifePulses(deps: PulseSeedingDeps): Promise<PulseSeedingReport> {
  const ownerTz = String(
    (await deps.getConfig('global.owner_timezone').catch(() => 'Asia/Shanghai')) ?? 'Asia/Shanghai',
  );

  // Read per boot, so editing the config applies at the next restart rather than
  // requiring a code change to take effect.
  const configured = await deps
    .getConfig('pulse.daily_baseline_times')
    .catch(() => undefined);
  const baselineTimes =
    Array.isArray(configured) && configured.length > 0
      ? configured.filter((t): t is string => typeof t === 'string')
      : ['09:00', '14:30', '21:00'];

  /*
   * One query answers both questions: who is resident on an always-on zone, and
   * does that manager have a campaign in flight. `EXISTS` keeps it to one round
   * trip instead of a query per agent.
   */
  const eligible = await deps.pool.query<{ agent_id: string; home_zone_id: string; role: string }>(
    `SELECT a.agent_id, a.home_zone_id, a.role
       FROM agents a
       JOIN zones z ON z.zone_id = a.home_zone_id
      WHERE z.lifecycle_mode = 'ALWAYS_ON'
        AND a.archived_at IS NULL
        AND a.agent_id NOT LIKE '%__clone_%'
        AND a.role = ANY($1::text[])
        AND (
          a.role <> 'ZONE_MANAGER'
          OR EXISTS (
            /*
             * "Has a live campaign" is a fact of the blackboard, not of a column
             * on campaigns: a manager writes into a campaign's board, and that is
             * what makes the campaign theirs to roll forward. The campaigns table
             * has no owner column (checked against the schema), so the board is
             * the truthful join.
             */
            SELECT 1
              FROM campaign_blackboards cb
              JOIN campaigns c ON c.campaign_id = cb.campaign_id
             WHERE cb.author_agent_id = a.agent_id AND c.status = 'ACTIVE'
          )
        )
      ORDER BY a.agent_id`,
    [[...PULSE_ROLES]],
  );

  /*
   * Disable pulses whose agent is no longer eligible, or whose baseline time is no
   * longer configured.
   *
   * Seeding only ever added rows. `foundry-architect` kept three enabled pulses after
   * its campaign closed — three wake-ups a day with nothing to roll forward, each
   * spending tokens to write "nothing to report". The eligible set above is the
   * authority; anything outside it is stale by definition, and a baseline time
   * dropped from `pulse.daily_baseline_times` should stop firing too.
   */
  const eligibleIds = eligible.rows.map((r) => r.agent_id);
  const wantedCron = baselineTimes
    .map((t) => /^(\d{2}):(\d{2})$/.exec(t.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => `${Number(m[2])} ${Number(m[1])} * * *`);
  const disabled = await deps.pool.query<{ target_agent_id: string }>(
    `UPDATE agent_schedules
        SET enabled = FALSE
      WHERE schedule_kind = 'SYSTEM_LIFE_PULSE'
        AND enabled = TRUE
        AND (
          NOT (target_agent_id = ANY($1::text[]))
          OR NOT (cron_expr = ANY($2::text[]))
        )
      RETURNING target_agent_id`,
    [eligibleIds, wantedCron],
  );

  let schedules = 0;
  for (const row of eligible.rows) {
    const created = await deps.chrono.ensureBaselineLifePulses(
      deps.pool,
      row.agent_id,
      row.home_zone_id,
      ownerTz,
      baselineTimes,
    );
    schedules += created.length;
  }

  return {
    eligibleAgents: eligible.rowCount ?? 0,
    schedules,
    disabledPulses: disabled.rowCount ?? 0,
    skippedRoles: ['WORKER_NPC', 'CURATOR', 'AUDITOR_MECHANIC', 'NEXUS_CONDUCTOR'],
  };
}
