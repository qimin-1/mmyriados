/**
 * Persistence for the task executor's own lifecycle transitions.
 *
 * The executor owns slot lifecycle, so it needs its own statements; they live
 * here so the executor holds none. Statements are inline literals with positional
 * placeholders and every value is bound.
 */
import type { Pool } from 'pg';

import { writeActivation, type ActivationMetrics } from './activation-log.js';
import { withTransaction } from '@ai-town/kernel-core';

import { wakeAsyncParentsOfTerminalTask } from './async-parent-wake.js';

export interface TaskIdentityRow {
  task_id: string;
  title: string;
  target_zone_id: string;
  assigned_agent_id: string | null;
  reviewer_agent_id: string | null;
  status: string;
  objective_spec: Record<string, unknown>;
  virtual_token_limit: string | number;
  /** Spent so far; read at each hop so the soft budget can be enforced mid-task. */
  tokens_consumed: string | number;
  rework_count: number;
  /** Set when the task serves a campaign; that campaign has its own daily budget. */
  campaign_id?: string | null;
  campaign_daily_token_budget?: string | number | null;
}

export interface AgentIdentityRow {
  agent_id: string;
  display_name: string;
  role: string;
  current_zone_id: string;
  home_zone_id: string;
  routing_tag: string;
  /**
   * The model this agent is pinned to, when the owner chose one.
   *
   * Loaded here because the working loop — not just the sideband chat — has to
   * honour it: a pin that only affected idle conversation meant a worker kept
   * running on the routing pool while the console showed a different model.
   */
  preferred_model_id: string | null;
}

export async function loadTask(pool: Pool, taskId: string): Promise<TaskIdentityRow | null> {
  const res = await pool.query(
    `SELECT t.task_id, t.title, t.target_zone_id, t.assigned_agent_id, t.reviewer_agent_id,
            t.status, t.objective_spec, t.virtual_token_limit, t.tokens_consumed, t.rework_count,
            t.campaign_id, c.daily_token_budget AS campaign_daily_token_budget
       FROM tasks t
       LEFT JOIN campaigns c ON c.campaign_id = t.campaign_id
      WHERE t.task_id = $1`,
    [taskId],
  );
  return (res.rows[0] as TaskIdentityRow | undefined) ?? null;
}

export async function loadAgent(pool: Pool, agentId: string): Promise<AgentIdentityRow | null> {
  const res = await pool.query(
    'SELECT agent_id, display_name, role, current_zone_id, home_zone_id, routing_tag, preferred_model_id FROM agents WHERE agent_id = $1',
    [agentId],
  );
  return (res.rows[0] as AgentIdentityRow | undefined) ?? null;
}

export async function zoneStatus(pool: Pool, zoneId: string): Promise<string | null> {
  const res = await pool.query('SELECT runtime_status FROM zones WHERE zone_id = $1', [zoneId]);
  return res.rows[0] ? String(res.rows[0]['runtime_status']) : null;
}

/**
 * The real context window for an agent's next call.
 *
 * The assembler used to be handed a constant 128 000, which clamped the spec's
 * 500K (worker) / 1M (manager) ceilings to a fifth of their budget and made the
 * 85% compaction threshold fire at ~109K. Resolution order: the agent's pinned
 * model, then the largest enabled chat model, then the old constant as a floor.
 */
export async function contextLimitFor(pool: Pool, agentId: string): Promise<number> {
  const res = await pool.query<{ lim: string | number }>(
    `SELECT COALESCE(
       (SELECT COALESCE(am.override_context_window, am.physical_context_limit)
          FROM api_models am
         WHERE am.model_id = a.preferred_model_id AND am.enabled = TRUE),
       (SELECT MAX(COALESCE(am.override_context_window, am.physical_context_limit))
          FROM api_models am
         WHERE am.enabled = TRUE AND am.model_kind = 'CHAT'),
       128000
     )::int AS lim
       FROM agents a
      WHERE a.agent_id = $1`,
    [agentId],
  );
  return Number(res.rows[0]?.lim ?? 128_000);
}

export async function parkTaskAtDoor(pool: Pool, taskId: string): Promise<void> {
  await pool.query('UPDATE tasks SET status = $2 WHERE task_id = $1', [taskId, 'QUEUED']);
}

export async function markAgentWaiting(
  pool: Pool,
  agentId: string,
  zoneId: string,
): Promise<void> {
  await pool.query(
    'UPDATE agents SET lifecycle_state = $2, waiting_for_zone_id = $3, queued_since = NOW(), pinned_zone_id = $3 WHERE agent_id = $1',
    [agentId, 'DISPATCHED', zoneId],
  );
}

/**
 * Claims a task for execution, atomically.
 *
 * Returns false when another executor already claimed it. The caller must stop
 * in that case: the whole point is that exactly one run owns the task.
 *
 * Why the transition is in the WHERE clause: `runTask` reads the status, decides
 * whether to proceed, and only then claims. Two dispatches arriving together both
 * read QUEUED and both decided to run — measured live as two concurrent loops on
 * one task, each re-reading the campaign blackboard and neither settling. A
 * conditional update makes the database, not a prior read, the arbiter.
 */
export async function claimTask(pool: Pool, taskId: string): Promise<boolean> {
  const res = await pool.query(
    `UPDATE tasks SET status = 'RUNNING'
      WHERE task_id = $1
        AND status IN ('QUEUED', 'DISPATCHED')
      RETURNING task_id`,
    [taskId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function enterZone(
  pool: Pool,
  agentId: string,
  zoneId: string,
  taskId: string,
): Promise<void> {
  await pool.query(
    'UPDATE agents SET current_zone_id = $2, pinned_zone_id = $2, lifecycle_state = $3, active_task_id = $4, last_active_at = NOW() WHERE agent_id = $1',
    [agentId, zoneId, 'ACTIVE_STEP', taskId],
  );
}

export async function heartbeatLease(pool: Pool, leaseId: string): Promise<void> {
  // Extend to the zone's own TTL, not a fixed 45s. Zones default to 180s, so a
  // 45s reset shortened the owner-granted lease on every beat: one slow beat
  // (GC pause, a busy database) and the reaper handed a live agent's slot away.
  await pool.query(
    "UPDATE zone_leases l SET last_heartbeat_at = NOW(), expires_at = NOW() + make_interval(secs => COALESCE((SELECT lease_ttl_sec FROM zones WHERE zone_id = l.zone_id), 180)) WHERE l.lease_id = $1 AND l.released_at IS NULL",
    [leaseId],
  );
}

export async function settleTask(
  pool: Pool,
  taskId: string,
  tokensUsed: number,
): Promise<void> {
  await pool.query(
    'UPDATE tasks SET status = $2, tokens_consumed = tokens_consumed + $3 WHERE task_id = $1',
    [taskId, 'VERIFY_PENDING', tokensUsed],
  );
}

/**
 * Adds a run's usage without touching status.
 *
 * Suspension and quota-stop paths need this: `settleTask` is only for the happy
 * path, so a task that parked kept `tokens_consumed = 0` for the run that just
 * spent real money and resumed with its budget intact.
 */
export async function recordTaskTokens(
  pool: Pool,
  taskId: string,
  tokensUsed: number,
): Promise<void> {
  if (!Number.isFinite(tokensUsed) || tokensUsed <= 0) return;
  await pool.query(
    'UPDATE tasks SET tokens_consumed = tokens_consumed + $2 WHERE task_id = $1',
    [taskId, Math.round(tokensUsed)],
  );
}

export async function markAgentVerifyPending(pool: Pool, agentId: string): Promise<void> {
  await pool.query(
    'UPDATE agents SET lifecycle_state = $2, last_active_at = NOW() WHERE agent_id = $1',
    [agentId, 'VERIFY_PENDING'],
  );
}

export async function upsertCheckpoint(
  pool: Pool,
  taskId: string,
  stepSeq: number,
  summary: string,
  idempotencyKey: string,
): Promise<void> {
  // task_checkpoints is keyed by task_id alone; last_step_idempotency is NOT NULL.
  await pool.query(
    'INSERT INTO task_checkpoints (task_id, step_seq, last_step_idempotency, compacted_summary) VALUES ($1, $2, $3::uuid, $4) ON CONFLICT (task_id) DO UPDATE SET step_seq = EXCLUDED.step_seq, last_step_idempotency = EXCLUDED.last_step_idempotency, compacted_summary = EXCLUDED.compacted_summary, updated_at = NOW()',
    [taskId, stepSeq, idempotencyKey, summary],
  );
}

export async function logActivation(
  pool: Pool,
  agentId: string,
  taskId: string,
  summary: string,
  context: {
    agentRole: string;
    zoneId: string;
    /**
     * Duration and token counts.
     *
     * Required, not optional: the columns were simply omitted by every writer, so the
     * last fifteen rows all read `0ms / 0 tokens` and the activation report could not say
     * what an activation cost. A required argument makes a new call site decide.
     */
    metrics: ActivationMetrics;
  },
): Promise<void> {
  await writeActivation(pool, {
    agentId,
    agentRole: context.agentRole,
    wakeupSource: 'TASK_STEP',
    zoneId: context.zoneId,
    plane: 'ACTION',
    taskId,
    summary,
    status: 'COMPLETED',
    metrics: context.metrics,
  });
}

/**
 * Closes a task and wakes anything that parked on it.
 *
 * The wake is part of completing, not a separate concern: a parent sitting in
 * WAITING_ASYNC on this id has no other way of learning that the work it waits for
 * is done, and the measured result of forgetting it was an agent holding a slot
 * overnight while its child had finished hours earlier.
 */
export async function completeTask(pool: Pool, taskId: string): Promise<void> {
  await pool.query(
    'UPDATE tasks SET status = $2, completed_at = NOW() WHERE task_id = $1',
    [taskId, 'COMPLETED'],
  );
  // Best-effort: the ticker sweeps the same condition, so a failure here costs a
  // minute of delay rather than a permanently parked parent.
  await wakeAsyncParentsOfTerminalTask(pool, taskId, { note: 'child COMPLETED' }).catch(
    () => undefined,
  );
}

/**
 * Frees the agent, releases its lease, and wakes the next waiter at the door.
 *
 * All three steps must happen together: a lease left open holds the slot until
 * its TTL, and a waiter that is never enqueued waits forever because nothing else
 * scans the door queue.
 */
export async function releaseAgent(pool: Pool, agentId: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    // 1. Which zone was this agent holding? Needed to pick the right waiter.
    const lease = await client.query<{ zone_id: string }>(
      `SELECT zone_id FROM zone_leases
        WHERE agent_id = $1 AND released_at IS NULL
        ORDER BY acquired_at DESC LIMIT 1`,
      [agentId],
    );
    const zoneId = lease.rows[0]?.zone_id ?? null;

    // 2. Release the lease before the agent row changes, so a concurrent claim
    //    sees a free slot rather than a half-released one.
    if (zoneId) {
      await client.query(
        `UPDATE zone_leases SET released_at = NOW()
          WHERE agent_id = $1 AND released_at IS NULL`,
        [agentId],
      );
    }

    // 3. The agent itself: home, idle, no active task, no door reservation.
    await client.query(
      `UPDATE agents
          SET lifecycle_state = 'IDLE',
              pinned_zone_id = NULL,
              active_task_id = NULL,
              waiting_for_zone_id = NULL,
              queued_since = NULL,
              current_zone_id = home_zone_id
        WHERE agent_id = $1`,
      [agentId],
    );

    // 4. Wake the highest-priority agent waiting for that zone.
    if (!zoneId) return;
    const waiter = await client.query<{ agent_id: string; wait_priority: number }>(
      `SELECT agent_id, wait_priority FROM agents
        WHERE lifecycle_state = 'DISPATCHED' AND waiting_for_zone_id = $1
        ORDER BY wait_priority DESC, queued_since ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [zoneId],
    );
    const next = waiter.rows[0];
    if (next) {
      await client.query(
        `INSERT INTO event_queue (event_type, target_agent_id, coalesce_key, priority, payload_json)
         VALUES ('ZONE_SLOT_OPENED', $1, $2, $3, $4::jsonb)`,
        [
          next.agent_id,
          'zone_slot:' + zoneId,
          next.wait_priority ?? 50,
          JSON.stringify({ zoneId, releasedByAgentId: agentId }),
        ],
      );
      return;
    }

    // Nobody is at the door, but a task may still be QUEUED for this zone: its
    // dispatch event fired while its agent was busy, so nothing re-queued it.
    // Without this the zone sits idle until a lease TTL happens to expire.
    const queued = await client.query<{ task_id: string; assigned_agent_id: string | null }>(
      `SELECT task_id, assigned_agent_id FROM tasks
        WHERE target_zone_id = $1 AND status = 'QUEUED'
        ORDER BY priority DESC, created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [zoneId],
    );
    const task = queued.rows[0];
    if (!task) return;

    await client.query(
      `INSERT INTO event_queue (event_type, target_agent_id, coalesce_key, priority, payload_json)
       VALUES ('TASK_DISPATCH', $1, $2, 100, $3::jsonb)`,
      [
        task.assigned_agent_id,
        'zone_task:' + zoneId,
        JSON.stringify({ taskId: task.task_id, fromZoneSlotFreed: true, zoneId }),
      ],
    );
  });
}

export async function nextQueuedTaskFor(
  pool: Pool,
  agentId: string,
  zoneId: string,
): Promise<string | null> {
  const res = await pool.query(
    'SELECT task_id FROM tasks WHERE assigned_agent_id = $1 AND status = $2 AND target_zone_id = $3 ORDER BY priority DESC, created_at ASC LIMIT 1',
    [agentId, 'QUEUED', zoneId],
  );
  return res.rows[0] ? String(res.rows[0]['task_id']) : null;
}

export async function coreMemoryBlocksFor(
  pool: Pool,
  agentId: string,
): Promise<Array<{ block_label: string; block_content: string; max_tokens: number }>> {
  const res = await pool.query(
    'SELECT block_label, block_content, max_tokens FROM agent_core_memory_blocks WHERE agent_id = $1 ORDER BY block_label ASC',
    [agentId],
  );
  return res.rows as Array<{ block_label: string; block_content: string; max_tokens: number }>;
}

export async function playbooksForZone(
  pool: Pool,
  zoneId: string,
): Promise<
  Array<{
    playbook_id: string;
    when_scenario: string;
    pitfall_warning: string;
    proven_solution: string;
    confidence_score: string | number;
    is_pinned_iron_law: boolean;
  }>
> {
  const res = await pool.query(
    "SELECT playbook_id, when_scenario, pitfall_warning, proven_solution, confidence_score, is_pinned_iron_law FROM experience_playbooks WHERE scope_zone_id = $1 AND status = $2 ORDER BY is_pinned_iron_law DESC, confidence_score DESC LIMIT 20",
    [zoneId, 'ACTIVE'],
  );
  return res.rows as Array<{
    playbook_id: string;
    when_scenario: string;
    pitfall_warning: string;
    proven_solution: string;
    confidence_score: string | number;
    is_pinned_iron_law: boolean;
  }>;
}

export async function verifiedSkills(
  pool: Pool,
  limit = 2,
): Promise<Array<{ skill_id: string; display_name: string; full_skill_markdown: string }>> {
  const res = await pool.query(
    'SELECT skill_id, display_name, full_skill_markdown FROM skills_arsenal WHERE security_scan_state = $1 ORDER BY borrowed_count DESC LIMIT $2',
    ['VERIFIED_SAFE', limit],
  );
  return res.rows as Array<{
    skill_id: string;
    display_name: string;
    full_skill_markdown: string;
  }>;
}

/**
 * Skills this task has borrowed, with their full text.
 *
 * Slot 2 is a per-task allowance, not a library mirror: loading the whole
 * verified shelf there meant every task carried every skill in full and the
 * slot grew with the library rather than with the task. A borrowed skill is
 * recorded on the checkpoint (`borrowed_skill_ids`, written by `borrow_skill`),
 * and this reads back exactly those, so a resumed task still has the bodies it
 * asked for and nothing it did not.
 */
export async function borrowedSkillsForTask(
  pool: Pool,
  taskId: string,
): Promise<Array<{ skill_id: string; display_name: string; full_skill_markdown: string }>> {
  const res = await pool.query(
    "SELECT s.skill_id, s.display_name, s.full_skill_markdown FROM skills_arsenal s WHERE s.skill_id IN (SELECT jsonb_array_elements_text(COALESCE((SELECT borrowed_skill_ids FROM task_checkpoints WHERE task_id = $1 LIMIT 1), '[]'::jsonb))) AND s.security_scan_state = 'VERIFIED_SAFE' ORDER BY s.skill_id ASC",
    [taskId],
  );
  return res.rows as Array<{
    skill_id: string;
    display_name: string;
    full_skill_markdown: string;
  }>;
}

/**
 * Core-memory edits staged during this task, for slot 6's deferred increment.
 *
 * `core_memory_append/replace` stages rather than writes mid-task so slot 1 stays
 * byte-stable (spec §3.3 rule 2). The model still has to see what it staged, or
 * it will stage the same edit again on the next hop.
 */
export async function pendingCoreMemOpsFor(
  pool: Pool,
  taskId: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    "SELECT COALESCE((SELECT pending_core_mem_ops FROM task_checkpoints WHERE task_id = $1 LIMIT 1), '[]'::jsonb) AS ops",
    [taskId],
  );
  const ops = res.rows[0]?.['ops'];
  return Array.isArray(ops) ? (ops as Array<Record<string, unknown>>) : [];
}

export async function latestCheckpoint(
  pool: Pool,
  taskId: string,
): Promise<{
  compacted_summary: string | null;
  pending_user_directives: unknown;
  recent_raw_turns_json?: unknown;
  key_facts_json?: unknown;
} | null> {
  const res = await pool.query(
    'SELECT compacted_summary, pending_user_directives, recent_raw_turns_json, key_facts_json FROM task_checkpoints WHERE task_id = $1 ORDER BY step_seq DESC LIMIT 1',
    [taskId],
  );
  return (
    (res.rows[0] as
      | {
          compacted_summary: string | null;
          pending_user_directives: unknown;
          recent_raw_turns_json?: unknown;
          key_facts_json?: unknown;
        }
      | undefined) ?? null
  );
}

export async function rolePrompt(pool: Pool, templateKey: string): Promise<string | null> {
  const res = await pool.query(
    'SELECT active_prompt_text FROM prompt_templates WHERE template_key = $1 ORDER BY updated_at DESC LIMIT 1',
    [templateKey],
  );
  return res.rows[0] ? String(res.rows[0]['active_prompt_text']) : null;
}

export async function zoneUiSchema(pool: Pool, zoneId: string): Promise<unknown> {
  const res = await pool.query('SELECT ui_schema_json FROM zones WHERE zone_id = $1', [zoneId]);
  return res.rows[0] ? res.rows[0]['ui_schema_json'] : null;
}

/** Sets an agent to ACTIVE_STEP on a task (used by the foundry path too). */
export async function markAgentRunning(
  pool: Pool,
  agentId: string,
  taskId: string,
  zoneId: string,
): Promise<void> {
  await pool.query(
    'UPDATE agents SET lifecycle_state = $2, active_task_id = $3, pinned_zone_id = $4, current_zone_id = $4, last_active_at = NOW() WHERE agent_id = $1',
    [agentId, 'ACTIVE_STEP', taskId, zoneId],
  );
}

/**
 * Recent dossier summaries linked to a zone.
 *
 * `assembleAgentContext` has always accepted `archiveSummaries` for slot 3 and
 * nothing ever supplied it, so the "linked archive summaries" half of slot 3
 * was permanently empty even though `archive_dossier_nodes` carried the
 * material. Matched on the hierarchy path (dossiers are filed under a
 * `ministry:…/<zone_id>/…` path) or on the zone as the subject, and only the
 * top levels: a level-5 raw voucher is noise in a prompt.
 */
export async function archiveSummariesForZone(
  pool: Pool,
  zoneId: string,
): Promise<string[]> {
  const res = await pool.query<{ title: string; executive_summary: string | null }>(
    `SELECT title, executive_summary
       FROM archive_dossier_nodes
      WHERE (hierarchy_path LIKE '%' || $1 || '%' OR subject_ref_id = $1)
        AND level_depth <= 3
        AND executive_summary IS NOT NULL
        AND length(executive_summary) > 0
      ORDER BY level_depth ASC, created_at DESC
      LIMIT 5`,
    [zoneId],
  );
  return res.rows.map((row) =>
    row.executive_summary ? `${row.title}: ${row.executive_summary}` : row.title,
  );
}

/**
 * The queue events that woke this agent for this task.
 *
 * Slot 6 has a `[WAKEUP_EVENTS]` section that was always empty. The reason an
 * agent ran at all — a schedule firing, an approval resuming, a perception
 * alert — is exactly the context it otherwise has to guess at, and it is
 * already recorded in `event_queue`.
 */
export async function wakeupEventsForTask(
  pool: Pool,
  agentId: string,
  taskId: string,
): Promise<Array<{ eventType: string; summary: string }>> {
  const res = await pool.query<{ event_type: string; payload_json: unknown }>(
    `SELECT event_type, payload_json
       FROM event_queue
      WHERE target_agent_id = $1
        AND (payload_json->>'taskId' = $2 OR coalesce_key = $2)
      ORDER BY created_at DESC
      LIMIT 4`,
    [agentId, taskId],
  );
  return res.rows.map((row) => {
    const payload = (row.payload_json ?? {}) as Record<string, unknown>;
    /*
     * Every wake producer names its reason differently: schedules carry
     * `wakeReason`, a directive carries `directiveText`, a resumed approval
     * carries `resumedFromApproval`. Reading only the first key made a
     * directive's slot read "USER_DIRECTIVE | USER_DIRECTIVE", which tells the
     * agent nothing it could not already infer.
     */
    const detail = [
      'wakeReason',
      'directiveText',
      'reason',
      'resumedFromApproval',
      'fromZoneResume',
      'kind',
    ]
      .map((key) => payload[key])
      .find((value) => typeof value === 'string' && value.length > 0);
    return {
      eventType: row.event_type,
      summary: typeof detail === 'string' ? detail.slice(0, 160) : row.event_type,
    };
  });
}
