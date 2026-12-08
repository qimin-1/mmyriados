import {
  VALID_AGENT_TRANSITIONS,
  type AgentLifecycleState,
  cfg,
  onRuntimeConfigChange,
} from '@ai-town/shared-types';
import type { Pool, PoolClient } from 'pg';

export type PgQueryable = Pool | PoolClient;

export const DEFAULT_WAIT_PRIORITY = 50;
export let RESUME_WAIT_PRIORITY = cfg('wakeup.resume_priority_score');

const RESUMABLE_SUSPENDED_STATES: ReadonlySet<AgentLifecycleState> = new Set([
  'WAITING_ASYNC',
  'SUSPENDED_QUOTA',
  'SUSPENDED_APPROVAL',
  'SUSPENDED_HUMAN_ASSIST',
]);

export class InvalidAgentTransitionError extends Error {
  constructor(
    public readonly from: AgentLifecycleState,
    public readonly to: AgentLifecycleState,
  ) {
    super(`Invalid agent lifecycle transition: ${from} -> ${to}`);
    this.name = 'InvalidAgentTransitionError';
  }
}

export interface AgentCoordinateSnapshot {
  readonly agentId: string;
  readonly lifecycleState: AgentLifecycleState;
  readonly homeZoneId: string;
  readonly currentZoneId: string;
  readonly pinnedZoneId: string | null;
  readonly waitingForZoneId: string | null;
  readonly waitPriority: number;
  readonly queuedSince: Date | null;
  readonly activeTaskId: string | null;
  readonly lastActiveAt: Date | null;
}

export interface TransitionOptions {
  readonly targetZoneId?: string | null;
  readonly waitPriority?: number;
  readonly activeTaskId?: string | null;
  readonly now?: Date;
}

interface AgentRow {
  agent_id: string;
  lifecycle_state: AgentLifecycleState;
  home_zone_id: string;
  current_zone_id: string;
  pinned_zone_id: string | null;
  waiting_for_zone_id: string | null;
  wait_priority: number;
  queued_since: Date | string | null;
  active_task_id: string | null;
  last_active_at: Date | string | null;
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value : new Date(value);
}

function mapAgentRow(row: AgentRow): AgentCoordinateSnapshot {
  return {
    agentId: row.agent_id,
    lifecycleState: row.lifecycle_state,
    homeZoneId: row.home_zone_id,
    currentZoneId: row.current_zone_id,
    pinnedZoneId: row.pinned_zone_id,
    waitingForZoneId: row.waiting_for_zone_id,
    waitPriority: Number(row.wait_priority),
    queuedSince: toDateOrNull(row.queued_since),
    activeTaskId: row.active_task_id,
    lastActiveAt: toDateOrNull(row.last_active_at),
  };
}

/**
 * Return `true` when transitioning `from -> to` is permitted by `VALID_AGENT_TRANSITIONS`.
 */
export function isValidTransition(
  from: AgentLifecycleState,
  to: AgentLifecycleState,
): boolean {
  const allowed = VALID_AGENT_TRANSITIONS[from];
  return allowed.includes(to);
}

/**
 * Validate `from -> to` against `VALID_AGENT_TRANSITIONS`, throwing `InvalidAgentTransitionError` on violation.
 */
export function assertValidTransition(
  from: AgentLifecycleState,
  to: AgentLifecycleState,
): void {
  if (!isValidTransition(from, to)) {
    throw new InvalidAgentTransitionError(from, to);
  }
}

/**
 * Compute the next coordinate and queue-triplet snapshot for a valid lifecycle transition.
 * Pure function so coordinate invariants can be verified without database access.
 */
export function computeTransitionPatch(
  current: AgentCoordinateSnapshot,
  to: AgentLifecycleState,
  options: TransitionOptions = {},
): AgentCoordinateSnapshot {
  assertValidTransition(current.lifecycleState, to);
  const now = options.now ?? new Date();
  const nextTaskId =
    options.activeTaskId !== undefined ? options.activeTaskId : current.activeTaskId;

  if (to === 'IDLE') {
    return {
      ...current,
      lifecycleState: 'IDLE',
      currentZoneId: current.homeZoneId,
      pinnedZoneId: null,
      waitingForZoneId: null,
      waitPriority: DEFAULT_WAIT_PRIORITY,
      queuedSince: null,
      activeTaskId: null,
      lastActiveAt: now,
    };
  }

  if (to === 'DISPATCHED') {
    const isResumeFromSuspended = RESUMABLE_SUSPENDED_STATES.has(current.lifecycleState);
    const isRework = current.lifecycleState === 'VERIFY_PENDING';
    const resolvedPinnedZoneId = isResumeFromSuspended
      ? current.pinnedZoneId
      : isRework
        ? current.pinnedZoneId ?? current.currentZoneId
        : options.targetZoneId ?? current.pinnedZoneId;
    const resolvedWaitingZoneId =
      options.targetZoneId ??
      (isResumeFromSuspended
        ? current.pinnedZoneId ?? current.currentZoneId
        : current.waitingForZoneId ?? current.pinnedZoneId ?? current.currentZoneId);

    // Resuming from WAITING_ASYNC / SUSPENDED_* always enforces wait_priority = 100 and preserves pinned_zone_id.
    const resolvedPriority = isResumeFromSuspended
      ? RESUME_WAIT_PRIORITY
      : isRework
        ? options.waitPriority ?? RESUME_WAIT_PRIORITY
        : options.waitPriority ??
          (current.lifecycleState === 'CONNECTING' ? current.waitPriority : DEFAULT_WAIT_PRIORITY);

    return {
      ...current,
      lifecycleState: 'DISPATCHED',
      pinnedZoneId: resolvedPinnedZoneId,
      waitingForZoneId: resolvedWaitingZoneId,
      waitPriority: resolvedPriority,
      queuedSince: resolvedWaitingZoneId ? now : null,
      activeTaskId: nextTaskId,
    };
  }

  if (to === 'CONNECTING') {
    const targetZone =
      options.targetZoneId ?? current.waitingForZoneId ?? current.pinnedZoneId ?? current.currentZoneId;
    return {
      ...current,
      lifecycleState: 'CONNECTING',
      pinnedZoneId: targetZone,
      waitingForZoneId: null,
      queuedSince: null,
      activeTaskId: nextTaskId,
    };
  }

  if (to === 'ACTIVE_STEP') {
    const activeZone =
      options.targetZoneId ?? current.pinnedZoneId ?? current.waitingForZoneId ?? current.currentZoneId;
    return {
      ...current,
      lifecycleState: 'ACTIVE_STEP',
      currentZoneId: activeZone,
      pinnedZoneId: activeZone,
      waitingForZoneId: null,
      queuedSince: null,
      activeTaskId: nextTaskId,
      lastActiveAt: now,
    };
  }

  // WAITING_ASYNC | SUSPENDED_QUOTA | SUSPENDED_APPROVAL | SUSPENDED_HUMAN_ASSIST | VERIFY_PENDING
  return {
    ...current,
    lifecycleState: to,
    pinnedZoneId: current.pinnedZoneId ?? current.currentZoneId,
    waitingForZoneId: null,
    queuedSince: null,
    activeTaskId: nextTaskId,
    lastActiveAt: now,
  };
}

/**
 * Database-backed agent lifecycle FSM maintaining spatial coordinates and zone doorway queues.
 */
export class AgentLifecycleService {
  constructor(private readonly defaultDb?: PgQueryable) {}

  private resolveDb(db?: PgQueryable): PgQueryable {
    const target = db ?? this.defaultDb;
    if (!target) {
      throw new Error('Database pool or client is required');
    }
    return target;
  }

  async getAgentState(
    agentId: string,
    db?: PgQueryable,
  ): Promise<AgentCoordinateSnapshot> {
    const queryable = this.resolveDb(db);
    const res = await queryable.query<AgentRow>(
      `SELECT agent_id, lifecycle_state, home_zone_id, current_zone_id, pinned_zone_id,
              waiting_for_zone_id, wait_priority, queued_since, active_task_id, last_active_at
       FROM agents
       WHERE agent_id = $1`,
      [agentId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    return mapAgentRow(row);
  }

  async transition(
    client: PgQueryable,
    agentId: string,
    to: AgentLifecycleState,
    options: TransitionOptions = {},
  ): Promise<AgentCoordinateSnapshot> {
    const currentRes = await client.query<AgentRow>(
      `SELECT agent_id, lifecycle_state, home_zone_id, current_zone_id, pinned_zone_id,
              waiting_for_zone_id, wait_priority, queued_since, active_task_id, last_active_at
       FROM agents
       WHERE agent_id = $1
       FOR UPDATE`,
      [agentId],
    );
    const row = currentRes.rows[0];
    if (!row) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    const current = mapAgentRow(row);
    const next = computeTransitionPatch(current, to, options);

    const updatedRes = await client.query<AgentRow>(
      `UPDATE agents
       SET lifecycle_state = $2,
           current_zone_id = $3,
           pinned_zone_id = $4,
           waiting_for_zone_id = $5,
           wait_priority = $6,
           queued_since = $7,
           active_task_id = $8,
           last_active_at = $9
       WHERE agent_id = $1
       RETURNING agent_id, lifecycle_state, home_zone_id, current_zone_id, pinned_zone_id,
                 waiting_for_zone_id, wait_priority, queued_since, active_task_id, last_active_at`,
      [
        agentId,
        next.lifecycleState,
        next.currentZoneId,
        next.pinnedZoneId,
        next.waitingForZoneId,
        next.waitPriority,
        next.queuedSince,
        next.activeTaskId,
        next.lastActiveAt,
      ],
    );
    return mapAgentRow(updatedRes.rows[0]!);
  }

  /**
   * Find the highest-priority queued agent waiting at a zone's doorway (`ORDER BY wait_priority DESC, queued_since ASC LIMIT 1`).
   */
  async findNextWaitingAgent(
    client: PgQueryable,
    zoneId: string,
  ): Promise<AgentCoordinateSnapshot | null> {
    const res = await client.query<AgentRow>(
      `SELECT agent_id, lifecycle_state, home_zone_id, current_zone_id, pinned_zone_id,
              waiting_for_zone_id, wait_priority, queued_since, active_task_id, last_active_at
       FROM agents
       WHERE lifecycle_state = 'DISPATCHED'
         AND waiting_for_zone_id = $1
       ORDER BY wait_priority DESC, queued_since ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [zoneId],
    );
    const row = res.rows[0];
    return row ? mapAgentRow(row) : null;
  }
}

/**
 * Keeps the exported values in step with `system_configs`.
 *
 * They are captured at import time because callers use them as values,
 * so a snapshot published later has to write them again.
 */
function refreshFromRuntimeConfig(): void {
  RESUME_WAIT_PRIORITY = cfg('wakeup.resume_priority_score');
}
onRuntimeConfigChange(refreshFromRuntimeConfig);
