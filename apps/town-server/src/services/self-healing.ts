/**
 * Four-level self-healing + the daily audit sweep.
 *
 * Escalation is data-driven: each attempt is recorded on the task, and the level
 * is derived from the counters already present in the schema (`l1_retry_count`,
 * `rework_count`). That keeps the ladder inspectable after the fact instead of
 * hiding it in control flow.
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
}

const DEFAULT_L1_MAX = 3;
const DEFAULT_MAX_REWORKS = 3;
const DEFAULT_RETENTION_DAYS = 7;

export class SelfHealingService {
  constructor(private readonly deps: SelfHealingDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** Decide and apply the next healing step for a failed task. */
  async heal(taskId: string): Promise<HealingOutcome> {
    const res = await this.deps.pool.query<FailedTaskRow>(
      `SELECT task_id, title, status, l1_retry_count, rework_count,
              target_zone_id, assigned_agent_id
         FROM tasks WHERE task_id = $1`,
      [taskId],
    );
    const task = res.rows[0];
    if (!task) {
      return { taskId, level: 'L4_ISOLATE', escalated: false, reason: 'task not found' };
    }

    const l1Max = this.deps.l1MaxRetries ?? DEFAULT_L1_MAX;
    const maxReworks = this.deps.maxManagerReworks ?? DEFAULT_MAX_REWORKS;

    // L1: let the worker try again with its playbook.
    if (task.l1_retry_count < l1Max) {
      await this.deps.pool.query(
        `UPDATE tasks
            SET status = 'QUEUED',
                l1_retry_count = l1_retry_count + 1
          WHERE task_id = $1`,
        [taskId],
      );
      // The retry has to be dispatched. Setting the row back to QUEUED without an
      // event left the task waiting on a consumer that never comes; four foundry
      // wishes were parked this way for thirteen hours.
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

    // L2: mechanic-level intervention (restart the zone process, clear temp).
    // Modelled as an event so the runtime owns the actual kill/restart.
    await this.deps.pool.query(
      `INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
       VALUES ('ZONE_JOB_FINISHED', $1, 70, $2::jsonb)`,
      [
        task.assigned_agent_id,
        JSON.stringify({ kind: 'HEAL_L2_RESTART', taskId, zoneId: task.target_zone_id }),
      ],
    );

    // L3: manager asks foundry for a micro-fix script.
    if (task.rework_count < maxReworks) {
      await this.deps.pool.query(
        `UPDATE tasks SET rework_count = rework_count + 1 WHERE task_id = $1`,
        [taskId],
      );
      return {
        taskId,
        level: 'L3_FOUNDRY_FIX',
        escalated: false,
        reason: `restart dispatched; foundry fix ${task.rework_count + 1}/${maxReworks}`,
      };
    }

    // L4: isolate. One bad task must never cascade into a town-wide outage.
    await this.deps.pool.query(
      `UPDATE tasks
          SET status = 'FAILED_ESCALATED',
              objective_spec = COALESCE(objective_spec, '{}'::jsonb)
                               || jsonb_build_object('healingLevel', 'L4_ISOLATE')
        WHERE task_id = $1`,
      [taskId],
    );
    await this.deps.pool.query(
      `INSERT INTO archive_events
         (event_category, source_id, task_id, summary_text, payload_json)
       VALUES ('EXCEPTION_MAILBOX', 'audit_ops', $1, $2, $3::jsonb)`,
      [
        taskId,
        `task isolated after ${l1Max} retries and ${maxReworks} reworks`,
        JSON.stringify({ title: task.title, zoneId: task.target_zone_id }),
      ],
    );
    this.deps.wsHub.publishAlert('TOAST_ERROR', {
      reason: this.deps.scrubber.scrub(`task ${taskId} isolated into exception mailbox`),
      taskId,
    });
    return { taskId, level: 'L4_ISOLATE', escalated: true, reason: 'isolated' };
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
