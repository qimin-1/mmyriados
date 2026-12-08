/**
 * Repository helpers for the municipal tool handlers.
 *
 * Three operations the municipal zones need that no existing repo module
 * covered: patching a live schedule, quarantining a scanned skill, and probing a
 * model. Kept here rather than inline in the handler so the SQL stays in one
 * place, bound with positional placeholders, and easy to assert in a test.
 */
import { nextCronRunAfter } from '@ai-town/kernel-core';
import type { Pool } from 'pg';

import type { MunicipalDeps } from './municipal-tool-types.js';

export interface SchedulePatch {
  readonly cronExpr?: string;
  /** Shifts `next_run_at` this many minutes from now. */
  readonly delayMinutes?: number;
  readonly perRunTokenBudget?: number;
  readonly enabled?: boolean;
}

/**
 * Patches a schedule in place.
 *
 * `create_agent_schedule` had a handler but nothing could change what it
 * created: the only update path was `PATCH /api/schedules/:id`, which touches
 * `enabled` and `wake_reason` and nothing else. A manager that set up a nightly
 * cron had no way to change its cadence from a task.
 *
 * Each column is written only when the caller supplied it, using COALESCE over
 * nullable parameters, so an omitted field keeps its stored value.
 */
export async function updateAgentSchedule(
  pool: Pool,
  scheduleId: string,
  patch: SchedulePatch,
): Promise<boolean> {
  const cronExpr = patch.cronExpr ?? null;
  const perRunTokenBudget = patch.perRunTokenBudget ?? null;
  const enabled = patch.enabled === undefined ? null : patch.enabled;

  // A new delay means a new absolute time; a new cron means the next slot after
  // now, computed with the same helper the create path uses.
  let nextRunAt: Date | null = null;
  if (patch.cronExpr && patch.cronExpr.length > 0) {
    nextRunAt = nextCronRunAfter(patch.cronExpr, 'Asia/Shanghai', new Date());
  } else if (patch.delayMinutes !== undefined && Number.isFinite(patch.delayMinutes)) {
    nextRunAt = new Date(Date.now() + Math.max(1, patch.delayMinutes) * 60_000);
  }

  const res = await pool.query(
    'UPDATE agent_schedules SET cron_expr = COALESCE($2, cron_expr), per_run_token_budget = COALESCE($3, per_run_token_budget), enabled = COALESCE($4, enabled), next_run_at = COALESCE($5, next_run_at) WHERE schedule_id = $1 RETURNING schedule_id',
    [scheduleId, cronExpr, perRunTokenBudget, enabled, nextRunAt],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface ScanStoreOutcome {
  readonly severity: 'CLEAN' | 'SUSPICIOUS' | 'MALICIOUS';
  readonly state: string;
  readonly flags: readonly string[];
}

/**
 * Scans a skill body and stores it in the state the scan implies.
 *
 * The mapping matches the REST route and the hunt scheduler, so a skill that
 * arrives through an agent lands in the same state as one that arrives over
 * HTTP: clean is usable, malicious is refused, anything in between waits for a
 * human. Storing the flags is what makes that wait actionable.
 */
export async function quarantineAndStore(
  deps: MunicipalDeps,
  skillId: string,
  markdown: string,
): Promise<ScanStoreOutcome> {
  const scan = deps.skillScanner.scan(markdown);
  const state =
    scan.severity === 'CLEAN'
      ? 'VERIFIED_SAFE'
      : scan.severity === 'MALICIOUS'
        ? 'REJECTED_MALICIOUS'
        : 'QUARANTINED';

  await deps.pool.query(
    'INSERT INTO skills_arsenal (skill_id, display_name, domain_category, brief_trigger_desc, full_skill_markdown, security_scan_state, security_report_json) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) ON CONFLICT (skill_id) DO UPDATE SET full_skill_markdown = EXCLUDED.full_skill_markdown, security_scan_state = EXCLUDED.security_scan_state, security_report_json = EXCLUDED.security_report_json, last_synced_at = NOW()',
    [
      skillId,
      skillId,
      'UNCLASSIFIED',
      markdown.slice(0, 200),
      markdown,
      state,
      JSON.stringify({ severity: scan.severity, flags: scan.flags }),
    ],
  );

  return { severity: scan.severity, state, flags: scan.flags };
}

/**
 * Probes one model and reports what the endpoint answered.
 *
 * The probe is the same one the vault screen offers; exposing it as a tool lets
 * a manager check a newly added model before routing work to it.
 */
export async function probeApiModel(
  deps: MunicipalDeps,
  modelId: string,
): Promise<unknown> {
  return deps.modelRouter.probeModel(modelId);
}
