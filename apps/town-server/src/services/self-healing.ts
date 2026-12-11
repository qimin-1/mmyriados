/**
 * Four-level self-healing + the daily audit sweep.
 *
 * Escalation is data-driven: each attempt is recorded on the task, and the level
 * is derived from the counters already present in the schema (`l1_retry_count`,
 * `rework_count`). That keeps the ladder inspectable after the fact instead of
 * hiding it in control flow.
 *
 * The ladder is strictly exclusive. The previous implementation dispatched an L2
 * restart before deciding whether the task had already exhausted its reworks, so a
 * task that reached L4 still emitted `HEAL_L2_RESTART` — and the dispatcher, seeing
 * a finished job, put the task back to QUEUED. The task revived forever: measured
 * on the live database as ten `TASK_DISPATCH {fromL2Restart}` events for tasks
 * already marked FAILED_ESCALATED with both counters at their maximum.
 */
import type { Pool } from 'pg';
import { nextCronRunAfter } from '@ai-town/kernel-core';
import type { TownWebSocketHub } from '../ws/town-hub.js';

export type HealingLevel = 'L1_RETRY' | 'L2_RESTART' | 'L3_FOUNDRY_FIX' | 'L4_ISOLATE';

export interface SelfHealingDeps {
  pool: Pool;
  wsHub: TownWebSocketHub;
  scrubber: { scrub(input: string): string };
  ownerTimezone: string;
  /** Hard caps from the spec. */
  l1MaxRetries?: number;
  maxManagerReworks?: number;
  /** Rows finished longer ago than this are pruned by the audit sweep. */
  retentionDays?: number;
  now?: () => Date;
}

export interface HealingOutcome {
  taskId: string;
  level: HealingLevel;
  escalated: boolean;
  reason: string;
}

interface FailedTaskRow {
  task_id: string;
  title: string;
  status: string;
  l1_retry_count: number;
  rework_count: number;
  target_zone_id: string;
  assigned_agent_id: string | null;
  /** objective_spec->>'kind'; HEAL_L3_REPAIR marks a foundry repair task. */
  kind: string | null;
}

const DEFAULT_L1_MAX = 3;
const DEFAULT_MAX_REWORKS = 3;
const DEFAULT_RETENTION_DAYS = 7;

export class SelfHealingService {
  constructor(private readonly deps: SelfHealingDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /**
   * Decide and apply the next healing step for a failed task.
   *
   * Exactly one branch runs. The order encodes the ladder:
   *
   *   L1  worker retries with its playbook, while attempts remain
   *   L2  the zone process is restarted and this task's workspace cleared
   *   L3  foundry is asked to repair the format, while reworks remain
   *   L4  the task is isolated into the exception mailbox — nothing is dispatched
   *
   * A task already marked FAILED_ESCALATED is refused outright: healing it again
   * is what produced the revive loop.
   */
  async heal(taskId: string): Promise<HealingOutcome> {
    const res = await this.deps.pool.query<FailedTaskRow>(
      `SELECT task_id, title, status, l1_retry_count, rework_count,
              target_zone_id, assigned_agent_id,
              objective_spec->>'kind' AS kind
         FROM tasks WHERE task_id = $1`,
      [taskId],
    );
    const task = res.rows[0];
    if (!task) {
      return { taskId, level: 'L4_ISOLATE', escalated: false, reason: 'task not found' };
    }

    /*
     * Isolation is terminal. Without this guard every boot would re-heal the same
     * escalated tasks, because the caller does not remember that it already did.
     */
    if (task.status === 'FAILED_ESCALATED') {
      return {
        taskId,
        level: 'L4_ISOLATE',
        escalated: false,
        reason: 'already isolated; no further healing',
      };
    }
    if (task.status === 'COMPLETED') {
      return { taskId, level: 'L4_ISOLATE', escalated: false, reason: 'already completed' };
    }

    const l1Max = this.deps.l1MaxRetries ?? DEFAULT_L1_MAX;
    const maxReworks = this.deps.maxManagerReworks ?? DEFAULT_MAX_REWORKS;

    // L1: the worker tries again with its playbook.
    if (task.l1_retry_count < l1Max) {
      await this.deps.pool.query(
        `UPDATE tasks
            SET status = 'QUEUED',
                l1_retry_count = l1_retry_count + 1
          WHERE task_id = $1`,
        [taskId],
      );
      // Setting the row back to QUEUED without an event left the task waiting on
      // a consumer that never comes; the dispatch is part of the retry.
      await this.deps.pool.query(
        `INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
         VALUES ('TASK_DISPATCH', $1, 100, $2::jsonb)`,
        [
          task.assigned_agent_id,
          JSON.stringify({ taskId, fromHealL1: true, attempt: task.l1_retry_count + 1 }),
        ],
      );
      this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
        taskId,
        lifecycleState: 'DISPATCHED',
        healingLevel: 'L1_RETRY',
      });
      return {
        taskId,
        level: 'L1_RETRY',
        escalated: false,
        reason: `worker retry ${task.l1_retry_count + 1}/${l1Max}`,
      };
    }

    /*
     * L2 + L3 are one decision, not two.
     *
     * The restart and the foundry repair only make sense while reworks remain: a
     * task that has exhausted them goes to L4 and must not touch its zone again.
     * The previous shape emitted the L2 restart *before* the rework test, and the
     * dispatcher revives whatever `HEAL_L2_RESTART` names, so a task already
     * isolated by L4 was put back to QUEUED and ran forever — measured on the live
     * database as 116 restarts of one foundry task inside ten minutes.
     *
     * The workspace is cleared first because a poisoned temp directory survives a
     * restart: the new process reads the same half-written files and fails the
     * same way, which reads as "the restart did nothing".
     */
    /*
     * A repair cannot be repaired.
     *
     * Decided BEFORE anything else in this branch, because every other action here is
     * undoable only in theory: the workspace is cleared and `HEAL_L2_RESTART` is
     * enqueued, and the dispatcher revives whatever that event names with an
     * unconditional `UPDATE ... SET status = 'QUEUED'`. Testing `isRepair` *after*
     * emitting it meant a task that had just been isolated was put straight back in
     * the queue — measured on the live database as 96 revivals of task 8249e057 and
     * 82 `ZONE_JOB_FINISHED` events, every one ending in the same upstream 400.
     *
     * Isolation is now complete as well: the agent goes back to IDLE and the exception
     * mailbox gets a record. The old early return left the agent holding a task that
     * would never run again, which is how `foundry-architect` sat in VERIFY_PENDING
     * with a dead task id.
     */
    const isRepair = task.kind === 'HEAL_L3_REPAIR';
    if (isRepair) {
      await this.isolateTask(taskId, task, 'L3_REPAIR_FAILED', 'a foundry repair failed again');
      return {
        taskId,
        level: 'L4_ISOLATE',
        escalated: true,
        reason: 'a foundry repair failed again; escalating instead of deriving another',
      };
    }

    if (task.rework_count < maxReworks) {
      await this.clearTaskWorkspace(task.target_zone_id, taskId);
      await this.deps.pool.query(
        `INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
         VALUES ('ZONE_JOB_FINISHED', $1, 70, $2::jsonb)`,
        [
          task.assigned_agent_id,
          JSON.stringify({
            kind: 'HEAL_L2_RESTART',
            taskId,
            zoneId: task.target_zone_id,
          }),
        ],
      );

      // L3: foundry writes a micro-fix, while reworks remain. This branch returns;
      // control does not fall through to L4 in the same call.
      //
      // The counter is advanced here, by this statement, because nothing else does:
      // `createFoundryRepair` inserts a child task and `reviewer-runner` only counts
      // *rejections*. Without this the guard was `0 < 3` forever and every failure
      // produced another repair task — measured on the live database as 107
      // `Heal repair for:` children under one parent.
      const rework = await this.createFoundryRepair(taskId, task);
      await this.deps.pool.query(
        `UPDATE tasks SET rework_count = rework_count + 1 WHERE task_id = $1`,
        [taskId],
      );
      return {
        taskId,
        level: 'L3_FOUNDRY_FIX',
        escalated: false,
        reason: `zone restart dispatched; foundry repair ${task.rework_count + 1}/${maxReworks}${
          rework ? '' : ' (repair task could not be created)'
        }`,
      };
    }

    // L4: isolate. One bad task must never cascade into a town-wide outage, and
    // nothing is dispatched from here — that is what ended the revive loop.
    await this.deps.pool.query(
      `UPDATE tasks
          SET status = 'FAILED_ESCALATED',
              objective_spec = COALESCE(objective_spec, '{}'::jsonb)
                               || jsonb_build_object('healingLevel', 'L4_ISOLATE')
        WHERE task_id = $1`,
      [taskId],
    );
    /*
     * Once per incident, not once per evaluation.
     *
     * The ladder re-evaluates a task on every pass, so this insert ran again each time and
     * one deployment accumulated 2895 `EXCEPTION_MAILBOX` rows across 18 tasks. The pair
     * (task, text) identifies the incident; a task that escalates again later with a
     * different reason still gets its own row.
     */
    await this.deps.pool.query(
      `INSERT INTO archive_events
         (event_category, source_id, task_id, summary_text, payload_json)
       SELECT 'EXCEPTION_MAILBOX', 'audit_ops', $1, $2, $3::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM archive_events
           WHERE event_category = 'EXCEPTION_MAILBOX'
             -- IS NOT DISTINCT FROM rather than equality: a NULL task_id never
             -- matches anything, so an orphaned incident would repeat every pass.
             AND task_id IS NOT DISTINCT FROM $1
             AND summary_text = $2
        )`,
      [
        taskId,
        `task isolated after ${l1Max} retries and ${maxReworks} reworks`,
        JSON.stringify({ title: task.title, zoneId: task.target_zone_id }),
      ],
    );
    // The agent holding this task would otherwise sit in ACTIVE_STEP forever.
    if (task.assigned_agent_id) {
      await this.deps.pool.query(
        `UPDATE agents
            SET lifecycle_state = 'IDLE',
                active_task_id = NULL,
                waiting_for_zone_id = NULL,
                queued_since = NULL,
                pinned_zone_id = NULL
          WHERE agent_id = $1 AND active_task_id = $2`,
        [task.assigned_agent_id, taskId],
      );
    }
    this.deps.wsHub.publishAlert('TOAST_ERROR', {
      reason: this.deps.scrubber.scrub(`task ${taskId} isolated into exception mailbox`),
    });

    return {
      taskId,
      level: 'L4_ISOLATE',
      escalated: true,
      reason: `isolated after ${l1Max} retries and ${maxReworks} reworks`,
    };
  }

  /**
   * Removes a task's scratch directory before the zone restarts.
   *
   * Best-effort by design: a missing directory is the normal case for a task that
   * never wrote one, and a deletion failure must not block the restart that the
   * healing ladder has already decided on.
   */
  private async clearTaskWorkspace(zoneId: string, taskId: string): Promise<void> {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const dataDir = process.env['TOWN_DATA_DIR'] ?? 'data';
    const target = path.resolve(
      dataDir,
      'zones-workspaces',
      zoneId.replace(/[^a-zA-Z0-9._-]/g, '_'),
      'tasks',
      taskId,
    );
    try {
      await fs.rm(target, { recursive: true, force: true });
    } catch {
      // A workspace that cannot be removed is reported by the restart result, not
      // here: there is no useful recovery action at this layer.
    }
  }

  /**
   * Asks foundry to repair the task's output format.
   *
   * The repair is a normal task in `zone.foundry` with the failed task as its
   * parent, so it inherits the same review and settlement path as any other work
   * instead of being a special case the dispatcher has to know about.
   *
   * The worker and reviewer are named explicitly. A repair used to be inserted
   * with no `assigned_agent_id`, so `runTask` could only report "task has no
   * assigned agent", which healed into another unassigned repair — measured on the
   * live database as 64 repairs, every one of them unassigned.
   */
  /**
   * Isolates a task and releases everything holding on to it.
   *
   * The three writes are one decision: the task stops, the agent stops waiting for it,
   * and the exception mailbox gets a record an operator can read. The previous L4 path
   * did the first and the third but skipped the second, and the L3-repair branch did
   * only the first — both left an agent parked on a task that would never run.
   */
  private async isolateTask(
    taskId: string,
    task: Pick<FailedTaskRow, 'title' | 'target_zone_id' | 'assigned_agent_id'>,
    reason: string,
    summary: string,
  ): Promise<void> {
    await this.deps.pool.query(
      `UPDATE tasks
          SET status = 'FAILED_ESCALATED',
              objective_spec = COALESCE(objective_spec, '{}'::jsonb)
                || jsonb_build_object(
                     'healingLevel', 'L4_ISOLATE',
                     'isolatedReason', $2::text
                   )
        WHERE task_id = $1
          AND status NOT IN ('COMPLETED', 'FAILED_ESCALATED')`,
      [taskId, reason],
    );
    if (task.assigned_agent_id) {
      await this.deps.pool.query(
        `UPDATE agents
            SET lifecycle_state = 'IDLE',
                active_task_id = NULL,
                waiting_for_zone_id = NULL,
                queued_since = NULL,
                pinned_zone_id = NULL
          WHERE agent_id = $1
            AND (active_task_id = $2 OR active_task_id IS NULL)`,
        [task.assigned_agent_id, taskId],
      );
    }
    // Same guard as the isolation writer: one row per (task, summary).
    await this.deps.pool.query(
      `INSERT INTO archive_events
         (event_category, source_id, task_id, summary_text, payload_json)
       SELECT 'EXCEPTION_MAILBOX', 'audit_ops', $1, $2, $3::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM archive_events
           WHERE event_category = 'EXCEPTION_MAILBOX'
             -- IS NOT DISTINCT FROM rather than equality: a NULL task_id never
             -- matches anything, so an orphaned incident would repeat every pass.
             AND task_id IS NOT DISTINCT FROM $1
             AND summary_text = $2
        )`,
      [
        taskId,
        summary,
        JSON.stringify({ title: task.title, zoneId: task.target_zone_id, reason }),
      ],
    );
  }

  private async createFoundryRepair(taskId: string, task: FailedTaskRow): Promise<boolean> {
    try {
      const inserted = await this.deps.pool.query<{ task_id: string }>(
        `INSERT INTO tasks (
           parent_task_id, target_zone_id, assigned_agent_id, reviewer_agent_id,
           title, objective_spec, priority, status, virtual_token_limit
         ) VALUES (
           $1, 'zone.foundry', 'foundry-architect', 'mayor',
           $2, $3::jsonb, 80, 'QUEUED', 200000
         ) RETURNING task_id`,
        [
          taskId,
          `Heal repair for: ${task.title}`.slice(0, 250),
          JSON.stringify({
            kind: 'HEAL_L3_REPAIR',
            parentTaskId: taskId,
            failedTitle: task.title,
            failedZoneId: task.target_zone_id,
            instruction:
              'The parent task failed repeatedly on its output format. Inspect its checkpoint and ' +
              'rewrite the adapter output so the smoke round passes, then publish the fix.',
          }),
        ],
      );
      const repairId = inserted.rows[0]?.task_id;
      if (!repairId) return false;
      await this.deps.pool.query(
        `INSERT INTO event_queue (event_type, priority, payload_json)
         VALUES ('TASK_DISPATCH', 80, $1::jsonb)`,
        [JSON.stringify({ taskId: repairId, fromHealL3: true, parentTaskId: taskId })],
      );
      return true;
    } catch {
      // The counters were already advanced; the next heal attempt retries the
      // repair. Reporting false keeps the caller's reason honest.
      return false;
    }
  }
  /**
   * Daily audit sweep (spec: 04:00 owner-local).
   *
   * Cleans finished rows so a long-lived server does not accumulate dead data.
   * `archive_events` is append-only by trigger and is never touched.
   */
  async auditSweep(): Promise<{
    eventsPruned: number;
    leasesPruned: number;
    timersPaused: number;
  }> {
    const retention = this.deps.retentionDays ?? DEFAULT_RETENTION_DAYS;

    const events = await this.deps.pool.query(
      `DELETE FROM event_queue
        WHERE status IN ('DONE', 'DEAD_LETTER')
          AND processed_at IS NOT NULL
          AND processed_at < NOW() - ($1 || ' days')::interval`,
      [String(retention)],
    );

    const leases = await this.deps.pool.query(
      `DELETE FROM zone_leases
        WHERE released_at IS NOT NULL
          AND released_at < NOW() - ($1 || ' days')::interval`,
      [String(retention)],
    );

    // Zombie timers: enabled AI timers belonging to a paused or disabled zone.
    const timers = await this.deps.pool.query(
      `UPDATE agent_schedules s
          SET paused_by_zone = TRUE
         FROM zones z
        WHERE s.zone_id = z.zone_id
          AND s.enabled = TRUE
          AND s.paused_by_zone = FALSE
          AND z.runtime_status = 'DISABLED'`,
    );

    const summary = {
      eventsPruned: events.rowCount ?? 0,
      leasesPruned: leases.rowCount ?? 0,
      timersPaused: timers.rowCount ?? 0,
    };
    this.deps.wsHub.pushCyberPulse({
      kind: 'MATRIX',
      data: { lane: 'KERNEL', level: 'INFO', text: `audit sweep ${JSON.stringify(summary)}` },
    });
    return summary;
  }

  /** Next 04:00 in the owner's timezone, for status reporting. */
  nextAuditAt(): Date {
    return nextCronRunAfter('0 4 * * *', this.deps.ownerTimezone, this.now());
  }
}
