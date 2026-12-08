/**
 * 现场摸底简报 — the Analyst NPC's deterministic intake (spec 4.2).
 *
 * Every baseline pulse starts by surveying the perception station, the
 * archives and the audit trail before management rolls H1/H2/H3. The column
 * `strategic_horizons.last_scout_brief` existed with nothing writing it, so the
 * horizon roll always ran blind and the brief the spec describes never existed
 * outside a manual API call.
 *
 * This is a snapshot of live rows, not model prose: it costs zero tokens, cannot
 * invent a number, and always describes the database at the moment of the pulse.
 * The human-readable text is Chinese because that is what the town's operator
 * reads; the numbers behind it are returned separately for programmatic use.
 */
import type { Pool } from 'pg';

export interface ScoutBriefStats {
  readonly perceptionOnline: number;
  readonly perceptionStale: number;
  readonly tasksRunning: number;
  readonly tasksBlocked: number;
  readonly worstBlockedZone: string | null;
  readonly approvalsPending: number;
  readonly archiveEvents24h: number;
  readonly depotArtifacts24h: number;
  readonly activeCampaigns: number;
}

export interface ScoutBrief {
  readonly brief: string;
  readonly stats: ScoutBriefStats;
  readonly generatedAt: Date;
}

interface CounterRow {
  [key: string]: string | number | null;
}

/**
 * `sv-SE` formats as `YYYY-MM-DD HH:MM`, which is the same order the spec uses and
 * stays sortable. `Intl` applies the owner timezone without any date library.
 */
export function formatBriefStamp(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
  } catch {
    // A typo'd timezone must not silence the pulse: fall back to UTC.
    return `${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  }
}

/**
 * Nine counters and the worst-hit zone, each query short enough to read at once.
 * "Blocked" means parked on something other than the worker's own progress
 * (async wait, quota, approval, human assist, rework); the status names are the
 * schema's own CHECK values, so no value here is built from input.
 */
export async function buildScoutBrief(
  pool: Pool,
  options: { readonly now?: Date; readonly ownerTimezone?: string } = {},
): Promise<ScoutBrief> {
  const now = options.now ?? new Date();
  const timeZone = options.ownerTimezone ?? 'Asia/Shanghai';

  const [perceptionRes, tasksRes, governanceRes, flowRes] = await Promise.all([
    pool.query<CounterRow>(
      "SELECT (SELECT COUNT(*) FROM perception_hot_states WHERE online_status = 'ONLINE') AS perception_online, (SELECT COUNT(*) FROM perception_hot_states WHERE last_seen_at < NOW() - INTERVAL '24 hours') AS perception_stale",
    ),
    pool.query<CounterRow>(
      "SELECT (SELECT COUNT(*) FROM tasks WHERE status = 'RUNNING') AS tasks_running, (SELECT COUNT(*) FROM tasks WHERE status IN ('WAITING_ASYNC', 'SUSPENDED_QUOTA', 'SUSPENDED_APPROVAL', 'SUSPENDED_HUMAN_ASSIST', 'REJECTED_REWORK')) AS tasks_blocked",
    ),
    pool.query<CounterRow>(
      "SELECT (SELECT COUNT(*) FROM approval_requests WHERE status = 'PENDING') AS approvals_pending, (SELECT COUNT(*) FROM campaigns WHERE status = 'ACTIVE') AS active_campaigns",
    ),
    pool.query<CounterRow>(
      "SELECT (SELECT COUNT(*) FROM archive_events WHERE occurred_at >= NOW() - INTERVAL '24 hours') AS archive_24h, (SELECT COUNT(*) FROM depot_artifacts WHERE created_at >= NOW() - INTERVAL '24 hours') AS depot_24h",
    ),
  ]);

  const tasksBlocked = Number(tasksRes.rows[0]?.['tasks_blocked'] ?? 0);
  const worstZoneRes =
    tasksBlocked > 0
      ? await pool.query<{ target_zone_id: string }>(
          "SELECT target_zone_id FROM tasks WHERE status IN ('WAITING_ASYNC', 'SUSPENDED_QUOTA', 'SUSPENDED_APPROVAL', 'SUSPENDED_HUMAN_ASSIST', 'REJECTED_REWORK') GROUP BY target_zone_id ORDER BY COUNT(*) DESC LIMIT 1",
        )
      : null;

  const stats: ScoutBriefStats = {
    perceptionOnline: Number(perceptionRes.rows[0]?.['perception_online'] ?? 0),
    perceptionStale: Number(perceptionRes.rows[0]?.['perception_stale'] ?? 0),
    tasksRunning: Number(tasksRes.rows[0]?.['tasks_running'] ?? 0),
    tasksBlocked,
    worstBlockedZone: worstZoneRes?.rows[0]?.target_zone_id ?? null,
    approvalsPending: Number(governanceRes.rows[0]?.['approvals_pending'] ?? 0),
    archiveEvents24h: Number(flowRes.rows[0]?.['archive_24h'] ?? 0),
    depotArtifacts24h: Number(flowRes.rows[0]?.['depot_24h'] ?? 0),
    activeCampaigns: Number(governanceRes.rows[0]?.['active_campaigns'] ?? 0),
  };

  const lines = [
    `【现场摸底简报】${formatBriefStamp(now, timeZone)} (${timeZone})`,
    `感知站：在线 ${String(stats.perceptionOnline)} · 24h 未报到 ${String(stats.perceptionStale)}`,
    `工单：在跑 ${String(stats.tasksRunning)} · 受阻 ${String(stats.tasksBlocked)}` +
      (stats.tasksBlocked > 0 && stats.worstBlockedZone
        ? `（${stats.worstBlockedZone}）`
        : ''),
    `审批：待决 ${String(stats.approvalsPending)} · 战役：活跃 ${String(stats.activeCampaigns)}`,
    `近 24h：档案 ${String(stats.archiveEvents24h)} 条 · 驿站入件 ${String(stats.depotArtifacts24h)}`,
  ];

  const quiet =
    stats.tasksRunning === 0 &&
    stats.tasksBlocked === 0 &&
    stats.approvalsPending === 0 &&
    stats.activeCampaigns === 0;
  if (quiet) lines.push('全镇无事：无在跑/受阻工单，无待决审批，无活跃战役。');

  return { brief: lines.join('\n'), stats, generatedAt: now };
}

export interface RecordScoutBriefInput {
  readonly ownerTimezone?: string;
  readonly ownerAgentId?: string;
  readonly scopeId?: string;
  readonly now?: Date;
}

/**
 * Writes the brief onto the town's global horizon and bumps `roll_count`.
 *
 * The upsert touches only `last_scout_brief`: H1/H2/H3 keep their current values,
 * because a pulse must not overwrite a plan a manager is actively working on.
 */
export async function recordScoutBrief(
  pool: Pool,
  input: RecordScoutBriefInput = {},
): Promise<{ brief: ScoutBrief; rollCount: number; lastScoutBrief: string }> {
  const scout = await buildScoutBrief(pool, {
    ...(input.now ? { now: input.now } : {}),
    ...(input.ownerTimezone ? { ownerTimezone: input.ownerTimezone } : {}),
  });

  const res = await pool.query<{ roll_count: string | number; last_scout_brief: string | null }>(
    "INSERT INTO strategic_horizons (scope_type, scope_id, owner_agent_id, last_scout_brief, roll_count, updated_at) VALUES ('GLOBAL_TOWN', $1, $2, $3, 1, NOW()) ON CONFLICT (scope_type, scope_id) DO UPDATE SET last_scout_brief = EXCLUDED.last_scout_brief, roll_count = strategic_horizons.roll_count + 1, updated_at = NOW() RETURNING roll_count, last_scout_brief",
    [input.scopeId ?? 'town', input.ownerAgentId ?? 'mayor', scout.brief],
  );

  const row = res.rows[0];
  return {
    brief: scout,
    rollCount: Number(row?.roll_count ?? 0),
    lastScoutBrief: row?.last_scout_brief ?? scout.brief,
  };
}

export interface HorizonPromotionOutcome {
  readonly promoted: boolean;
  readonly scopeType?: string;
  readonly scopeId?: string;
  readonly reason: string;
}

/**
 * H1 结单 0 等待晋升 (spec 4.2): when the task that *is* H1 closes, the staged H2
 * becomes the new H1 in the same breath — no scheduled sweep in between.
 *
 * The strategy routes accept `h1Current.taskId`, so that is the link; the
 * snake_case variant is accepted because manual rolls have used it. Promotion is
 * skipped when H2 is still empty: promoting `{}` would erase H1 and leave the
 * scope with no plan at all, which is worse than leaving the closed H1 visible.
 */
export async function promoteHorizonForClosedTask(
  pool: Pool,
  taskId: string,
): Promise<HorizonPromotionOutcome> {
  const matched = await pool.query<{
    scope_type: string;
    scope_id: string;
    h2_next_ready_json: Record<string, unknown>;
  }>(
    "SELECT scope_type, scope_id, h2_next_ready_json FROM strategic_horizons WHERE h1_current_json->>'taskId' = $1 OR h1_current_json->>'task_id' = $1 ORDER BY updated_at DESC LIMIT 1",
    [taskId],
  );

  const row = matched.rows[0];
  if (!row) {
    return { promoted: false, reason: 'no horizon moves with this task' };
  }

  const staged = row.h2_next_ready_json ?? {};
  if (Object.keys(staged).length === 0) {
    return {
      promoted: false,
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      reason: 'H2 is empty; nothing staged to promote',
    };
  }

  const { StrategicHorizonService } = await import('@ai-town/kernel-core');
  const service = new StrategicHorizonService();
  await service.promoteH2ToH1(
    pool,
    row.scope_type as 'GLOBAL_TOWN' | 'MINISTRY' | 'ZONE',
    row.scope_id,
    'success',
  );

  return {
    promoted: true,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    reason: `H2 promoted after ${taskId} closed`,
  };
}