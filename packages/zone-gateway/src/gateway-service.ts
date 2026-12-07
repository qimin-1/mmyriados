import {
  SYSTEM_CONFIG_DEFAULTS,
  type AgentLifecycleState,
  type AgentRole,
  type AutonomyMode,
  type LeaseMode,
  type LeasePlane,
} from '@ai-town/shared-types';
import { DepotService } from './depot-service.js';
import {
  checkDeleteBoundary,
  guardToolOutputContent,
  readLogSliceContent,
  type DbClientLike,
  type DbPoolLike,
  type DeleteBoundaryResult,
  type QueryResultLike,
  type ReadLogSliceResult,
  type StoredLogEntry,
  type ToolOutputGuardResult,
} from './gateway-guards.js';
import {
  approveOrRejectTaskTx,
  recordInspectionProbeTx,
} from './inspection-verifier.js';
import { assertCanAccessPlane } from './rbac-policy.js';

export type {
  DbClientLike,
  DbPoolLike,
  DeleteBoundaryResult,
  QueryResultLike,
  ReadLogSliceResult,
  ToolOutputGuardResult,
};

export class LeaseConflictError extends Error {
  readonly statusCode = 409 as const;
  constructor(message: string) {
    super(message);
    this.name = 'LeaseConflictError';
  }
}

export interface ZoneGatewayServiceOptions {
  readonly pool?: DbPoolLike;
  readonly hmacSecret: string;
  readonly depotService?: DepotService;
  readonly defaultLeaseTtlSec?: number;
  readonly maxInlineToolBytes?: number;
  readonly maxManagerReworks?: number;
  readonly onKillZombieProcess?: (lease: { leaseId: string; zoneId: string; agentId: string }) => Promise<void> | void;
}

export interface ConnectZoneInput {
  readonly agentId: string;
  readonly zoneId: string;
  readonly plane: LeasePlane;
  readonly taskId?: string;
  readonly leaseMode?: LeaseMode;
  readonly waitPriority?: number;
}

export interface ConnectZoneResult {
  readonly connected: boolean;
  readonly queued: boolean;
  readonly leaseId?: string;
  readonly expiresAt?: string;
  readonly waitingForZoneId?: string;
}

export interface DisconnectZoneInput {
  readonly leaseId: string;
  readonly agentId: string;
  readonly zoneId: string;
  readonly nextState?: AgentLifecycleState;
}

export class ZoneGatewayService {
  private readonly pool?: DbPoolLike;
  private readonly hmacSecret: string;
  private readonly depotService?: DepotService;
  private readonly defaultLeaseTtlSec: number;
  private readonly maxInlineToolBytes: number;
  private readonly maxManagerReworks: number;
  private readonly onKillZombieProcess?: ZoneGatewayServiceOptions['onKillZombieProcess'];
  private readonly logOverflowIndex = new Map<string, StoredLogEntry>();

  constructor(options: ZoneGatewayServiceOptions) {
    this.pool = options.pool;
    this.hmacSecret = options.hmacSecret;
    this.depotService = options.depotService;
    this.defaultLeaseTtlSec =
      options.defaultLeaseTtlSec ?? SYSTEM_CONFIG_DEFAULTS['gateway.default_lease_ttl_sec'];
    this.maxInlineToolBytes =
      options.maxInlineToolBytes ?? SYSTEM_CONFIG_DEFAULTS['gateway.max_inline_tool_bytes'];
    this.maxManagerReworks =
      options.maxManagerReworks ?? SYSTEM_CONFIG_DEFAULTS['healing.max_manager_reworks'];
    this.onKillZombieProcess = options.onKillZombieProcess;
  }

  private requirePool(): DbPoolLike {
    if (!this.pool) {
      throw new Error('ZoneGatewayService database pool is required for this operation');
    }
    return this.pool;
  }

  /**
   * 4-step connectZone handshake:
   * 1) Code-level RBAC
   * 2) Single active interactive ACTION lease per agent
   * 3) SELECT ... FOR UPDATE on zones + slot capacity check (if full -> DISPATCHED queue)
   * 4) Insert lease & transition agent to ACTIVE_STEP
   */
  async connectZone(input: ConnectZoneInput): Promise<ConnectZoneResult> {
    const pool = this.requirePool();
    const leaseMode: LeaseMode = input.leaseMode ?? 'ACTIVE_INTERACTIVE';
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const agentRes = await client.query(
        `SELECT agent_id, role, home_zone_id, wait_priority
         FROM agents WHERE agent_id = $1 FOR UPDATE`,
        [input.agentId],
      );
      if (agentRes.rows.length === 0) {
        throw new Error(`Agent not found: ${input.agentId}`);
      }
      const agent = agentRes.rows[0]!;
      const role = agent['role'] as AgentRole;
      const homeZoneId = agent['home_zone_id'] as string;

      let assignedTaskZone: string | null | undefined;
      if (input.taskId) {
        const taskRes = await client.query(
          `SELECT target_zone_id FROM tasks WHERE task_id = $1`,
          [input.taskId],
        );
        if (taskRes.rows.length === 0) {
          throw new Error(`Task not found: ${input.taskId}`);
        }
        assignedTaskZone = taskRes.rows[0]!['target_zone_id'] as string;
      }

      assertCanAccessPlane(role, input.plane, homeZoneId, input.zoneId, { assignedTaskZone });

      const zoneRes = await client.query(
        `SELECT zone_id, max_action_slots, lease_ttl_sec
         FROM zones WHERE zone_id = $1 FOR UPDATE`,
        [input.zoneId],
      );
      if (zoneRes.rows.length === 0) {
        throw new Error(`Zone not found: ${input.zoneId}`);
      }
      const zone = zoneRes.rows[0]!;
      const maxActionSlots = Number(zone['max_action_slots']);
      const leaseTtlSec = Number(zone['lease_ttl_sec'] ?? this.defaultLeaseTtlSec);

      if (input.plane === 'ACTION' && leaseMode === 'ACTIVE_INTERACTIVE') {
        const existingRes = await client.query(
          `SELECT lease_id, zone_id FROM zone_leases
           WHERE agent_id = $1 AND plane = 'ACTION' AND lease_mode = 'ACTIVE_INTERACTIVE'
             AND released_at IS NULL AND expires_at > NOW()`,
          [input.agentId],
        );
        if (existingRes.rows.length > 0) {
          const existingZone = existingRes.rows[0]!['zone_id'] as string;
          throw new LeaseConflictError(
            `Agent ${input.agentId} already holds an active interactive ACTION lease in ${existingZone}`,
          );
        }

        const countRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM zone_leases
           WHERE zone_id = $1 AND plane = 'ACTION' AND lease_mode = 'ACTIVE_INTERACTIVE'
             AND released_at IS NULL AND expires_at > NOW()`,
          [input.zoneId],
        );
        const activeCount = Number(countRes.rows[0]?.['cnt'] ?? 0);

        if (activeCount >= maxActionSlots) {
          const priority = input.waitPriority ?? Number(agent['wait_priority'] ?? 50);
          await client.query(
            `UPDATE agents
             SET lifecycle_state = 'DISPATCHED',
                 waiting_for_zone_id = $2,
                 wait_priority = GREATEST(wait_priority, $3),
                 queued_since = COALESCE(queued_since, NOW())
             WHERE agent_id = $1`,
            [input.agentId, input.zoneId, priority],
          );
          await client.query('COMMIT');
          return {
            connected: false,
            queued: true,
            waitingForZoneId: input.zoneId,
          };
        }
      }

      const leaseRes = await client.query(
        `INSERT INTO zone_leases (zone_id, agent_id, task_id, plane, lease_mode, expires_at)
         VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(secs => $6))
         RETURNING lease_id, expires_at`,
        [input.zoneId, input.agentId, input.taskId ?? null, input.plane, leaseMode, leaseTtlSec],
      );
      const leaseRow = leaseRes.rows[0]!;

      await client.query(
        `UPDATE agents
         SET lifecycle_state = 'ACTIVE_STEP',
             current_zone_id = $2,
             waiting_for_zone_id = NULL,
             queued_since = NULL,
             active_task_id = COALESCE($3, active_task_id),
             last_active_at = NOW()
         WHERE agent_id = $1`,
        [input.agentId, input.zoneId, input.taskId ?? null],
      );

      await client.query(
        `UPDATE zones SET last_used_at = NOW(), runtime_status = 'ONLINE', updated_at = NOW() WHERE zone_id = $1`,
        [input.zoneId],
      );

      await client.query('COMMIT');
      return {
        connected: true,
        queued: false,
        leaseId: String(leaseRow['lease_id']),
        expiresAt: new Date(String(leaseRow['expires_at'])).toISOString(),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  /**
   * Releases lease under zones row lock and wakes top waiting agent:
   * ORDER BY wait_priority DESC, queued_since ASC LIMIT 1.
   */
  async disconnectZone(
    input: DisconnectZoneInput,
  ): Promise<{ released: boolean; wokenAgentId: string | null }> {
    const pool = this.requirePool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      await client.query(`SELECT zone_id FROM zones WHERE zone_id = $1 FOR UPDATE`, [input.zoneId]);

      const relRes = await client.query(
        `UPDATE zone_leases SET released_at = NOW()
         WHERE lease_id = $1 AND agent_id = $2 AND zone_id = $3 AND released_at IS NULL
         RETURNING lease_id`,
        [input.leaseId, input.agentId, input.zoneId],
      );

      await client.query(
        `UPDATE agents SET lifecycle_state = $2, waiting_for_zone_id = NULL, queued_since = NULL
         WHERE agent_id = $1`,
        [input.agentId, input.nextState ?? 'IDLE'],
      );

      const wokenAgentId = await this.enqueueTopWaitingAgentTx(client, input.zoneId, input.leaseId);
      await client.query('COMMIT');
      return { released: relRes.rows.length > 0, wokenAgentId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  private async enqueueTopWaitingAgentTx(
    client: DbClientLike,
    zoneId: string,
    releasedByLeaseId: string,
  ): Promise<string | null> {
    const waitRes = await client.query(
      `SELECT agent_id, wait_priority
       FROM agents
       WHERE lifecycle_state = 'DISPATCHED' AND waiting_for_zone_id = $1
       ORDER BY wait_priority DESC, queued_since ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [zoneId],
    );

    if (waitRes.rows.length > 0) {
      const waiterId = String(waitRes.rows[0]!['agent_id']);
      const waitPriority = Number(waitRes.rows[0]!['wait_priority'] ?? 50);

      await client.query(
        `INSERT INTO event_queue (event_type, target_agent_id, coalesce_key, priority, payload_json)
         VALUES ('ZONE_SLOT_OPENED', $1, $2, $3, $4::jsonb)`,
        [
          waiterId,
          `zone_slot:${zoneId}`,
          waitPriority,
          JSON.stringify({ zoneId, releasedByLeaseId }),
        ],
      );
      return waiterId;
    }

    // Nobody is at the door, but a task may still be waiting for this zone: its
    // dispatch event fired while the only agent was busy, so nothing re-queued
    // it. Without this the slot sits idle until a lease TTL happens to expire.
    const queued = await client.query(
      `SELECT task_id, assigned_agent_id
       FROM tasks
       WHERE target_zone_id = $1 AND status = 'QUEUED'
       ORDER BY priority DESC, created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [zoneId],
    );
    const nextTask = queued.rows[0];
    if (!nextTask) return null;

    await client.query(
      `INSERT INTO event_queue (event_type, target_agent_id, coalesce_key, priority, payload_json)
       VALUES ('TASK_DISPATCH', $1, $2, 100, $3::jsonb)`,
      [
        nextTask['assigned_agent_id'],
        `zone_task:${zoneId}`,
        JSON.stringify({
          taskId: String(nextTask['task_id']),
          fromZoneSlotFreed: true,
          zoneId,
          releasedByLeaseId,
        }),
      ],
    );
    return String(nextTask['assigned_agent_id'] ?? '') || null;
  }

  async recordInspectionProbe(input: {
    taskId: string;
    reviewerAgentId: string;
    zoneId: string;
    stepSeq: number;
    probeType: 'inspect_workspace_diff' | 'inspect_state_probe' | 'inspect_terminal_tail';
    ts?: number;
  }): Promise<{ evidenceRef: string; ts: number }> {
    return recordInspectionProbeTx({
      ...input,
      pool: this.requirePool(),
      hmacSecret: this.hmacSecret,
    });
  }

  async approveOrRejectTask(input: {
    taskId: string;
    reviewerAgentId: string;
    verdict: 'APPROVE' | 'REJECT';
    evidenceRef: string;
    feedback?: string;
  }): Promise<{ status: string; reworkCount: number; circuitBreakerTriggered: boolean }> {
    return approveOrRejectTaskTx({
      ...input,
      pool: this.requirePool(),
      hmacSecret: this.hmacSecret,
      maxManagerReworks: this.maxManagerReworks,
    });
  }

  async guardToolOutput(input: {
    callId: string;
    zoneId: string;
    taskId?: string;
    outputText: string;
    inlineLimitBytes?: number;
  }): Promise<ToolOutputGuardResult> {
    return guardToolOutputContent({
      callId: input.callId,
      zoneId: input.zoneId,
      taskId: input.taskId,
      outputText: input.outputText,
      inlineLimitBytes: input.inlineLimitBytes ?? this.maxInlineToolBytes,
      depotService: this.depotService,
      logIndex: this.logOverflowIndex,
    });
  }

  async readLogSlice(input: {
    callId: string;
    keyword?: string;
    page?: number;
    pageSize?: number;
  }): Promise<ReadLogSliceResult> {
    return readLogSliceContent({
      ...input,
      depotService: this.depotService,
      logIndex: this.logOverflowIndex,
    });
  }

  async reapExpiredLeases(
    now?: Date,
  ): Promise<Array<{ leaseId: string; zoneId: string; wokenAgentId: string | null }>> {
    const pool = this.requirePool();
    const client = await pool.connect();
    const reaped: Array<{ leaseId: string; zoneId: string; wokenAgentId: string | null }> = [];

    try {
      await client.query('BEGIN');
      const expiredRes = await client.query(
        `UPDATE zone_leases
         SET released_at = NOW()
         WHERE released_at IS NULL AND expires_at <= COALESCE($1::timestamptz, NOW())
         RETURNING lease_id, zone_id, agent_id`,
        [now ? now.toISOString() : null],
      );

      for (const row of expiredRes.rows) {
        const leaseId = String(row['lease_id']);
        const zoneId = String(row['zone_id']);
        const agentId = String(row['agent_id']);

        await client.query(
          `UPDATE agents SET lifecycle_state = 'DISPATCHED' WHERE agent_id = $1 AND lifecycle_state = 'ACTIVE_STEP'`,
          [agentId],
        );

        await this.onKillZombieProcess?.({ leaseId, zoneId, agentId });
        const wokenAgentId = await this.enqueueTopWaitingAgentTx(client, zoneId, leaseId);
        reaped.push({ leaseId, zoneId, wokenAgentId });
      }

      await client.query('COMMIT');
      return reaped;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release?.();
    }
  }

  async deleteBoundaryCheck(input: {
    zoneId: string;
    taskId: string;
    targetPath: string;
    workspacesRoot: string;
    autonomyMode: AutonomyMode;
    agentId?: string;
    recordApprovalIfBlocked?: boolean;
  }): Promise<DeleteBoundaryResult> {
    return checkDeleteBoundary({
      ...input,
      pool: this.pool,
    });
  }
}
