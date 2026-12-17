/**
 * V7.2 Wave 4 operational services:
 *   * D65 device_instances & D66 edge_events
 *   * D67 sensor_rules, D69 notify_channels, D70 screen_handoffs
 *   * D71 change_plans & D72 change_steps (F21/T70: digest lock + 412 + manual-edit-safe rollback)
 *   * D73 incidents (F24/B34: persistent root_attempts across restarts)
 */
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool } from 'pg';
import { sha256Json } from './delivery-intent-service.js';

export class OpsV72Error extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'OpsV72Error';
  }
}

export interface ChangePlanRow {
  readonly change_id: string;
  readonly actor_ref: string;
  readonly base_rev: string | number;
  readonly graph_rev: string | number;
  readonly diff: Record<string, unknown>;
  readonly impact: Record<string, unknown>;
  readonly digest: string;
  readonly state: string;
  readonly rollback_ref: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface ChangeStepRow {
  readonly change_step_id: string;
  readonly change_id: string;
  readonly node_id: string;
  readonly phase: string;
  readonly target_rev: string | number;
  readonly previous_ref: string;
  readonly actual_rev: string | number | null;
  readonly manual_override_at: Date | null;
  readonly status: string;
  readonly check_result: Record<string, unknown>;
}

export interface IncidentRow {
  readonly incident_id: string;
  readonly fingerprint: string;
  readonly correlation_id: string;
  readonly severity: string;
  readonly owner_ref: string;
  readonly resource_refs: unknown[];
  readonly evidence: unknown[];
  readonly root_attempts: number;
  readonly status: string;
  readonly escalation: number;
  readonly due_at: Date;
  readonly resolved_at: Date | null;
  readonly muted_until: Date | null;
  readonly followup_ref: string | null;
}

export async function listDeviceInstances(pool: Pool): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query<Record<string, unknown>>(
    `SELECT instance_id, device_id, device_type, label, group_name, capability, allowed,
            state, pairing_id, replaced_by, last_seen, revoked_at, created_at
       FROM device_instances ORDER BY updated_at DESC LIMIT 100`,
  );
  return res.rows;
}

export async function registerDeviceInstance(
  pool: Pool,
  input: {
    readonly deviceId: string;
    readonly deviceType: string;
    readonly label: string;
    readonly groupName?: string;
    readonly capability?: unknown[];
    readonly allowed?: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  const res = await pool.query<Record<string, unknown>>(
    `INSERT INTO device_instances
       (device_id, device_type, label, group_name, capability, allowed, state, last_seen)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 'ACTIVE', NOW())
     RETURNING *`,
    [
      input.deviceId,
      input.deviceType,
      input.label,
      input.groupName ?? 'default',
      JSON.stringify(input.capability ?? []),
      JSON.stringify(input.allowed ?? {}),
    ],
  );
  return res.rows[0]!;
}

export async function transitionDeviceInstance(
  pool: Pool,
  instanceId: string,
  state: 'ACTIVE' | 'PAUSED' | 'REVOKED' | 'REPLACED',
  replacedBy?: string,
): Promise<Record<string, unknown>> {
  const upd = await pool.query<Record<string, unknown>>(
    `UPDATE device_instances
        SET state = $2::varchar,
            revoked_at = CASE WHEN $2::text = 'REVOKED' THEN COALESCE(revoked_at, NOW()) ELSE revoked_at END,
            replaced_by = COALESCE($3::uuid, replaced_by),
            updated_at = NOW()
      WHERE instance_id = $1
      RETURNING *`,
    [instanceId, state, replacedBy ?? null],
  );
  if (!upd.rows[0]) throw new OpsV72Error('DEVICE_NOT_FOUND', 'device instance not found', 404);
  return upd.rows[0];
}

export async function listSensorRules(pool: Pool): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query<Record<string, unknown>>(
    `SELECT * FROM sensor_rules ORDER BY updated_at DESC LIMIT 100`,
  );
  return res.rows;
}

export async function createSensorRule(
  pool: Pool,
  input: {
    readonly name: string;
    readonly scope?: Record<string, unknown>;
    readonly conditions: Record<string, unknown>;
    readonly durationSec?: number;
    readonly silenceSec?: number;
    readonly severity?: string;
    readonly actionSpec?: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  const res = await pool.query<Record<string, unknown>>(
    `INSERT INTO sensor_rules
       (name, scope, conditions, duration_sec, silence_sec, severity, action_spec)
     VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7::jsonb)
     RETURNING *`,
    [
      input.name,
      JSON.stringify(input.scope ?? {}),
      JSON.stringify(input.conditions),
      input.durationSec ?? 0,
      input.silenceSec ?? 0,
      input.severity ?? 'WARN',
      JSON.stringify(input.actionSpec ?? {}),
    ],
  );
  return res.rows[0]!;
}

export async function previewChangePlan(
  pool: Pool,
  input: {
    readonly actorRef: string;
    readonly baseRev: number;
    readonly diff: Record<string, unknown>;
    readonly nodeIds: string[];
  },
): Promise<{ plan: ChangePlanRow; steps: ChangeStepRow[]; currentGraphRev: number }> {
  const graphCountRes = await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM nexus_edges`);
  const currentGraphRev = Math.max(1, Number(graphCountRes.rows[0]?.cnt ?? 0) + 1);
  const digest = sha256Json({ baseRev: input.baseRev, graphRev: currentGraphRev, diff: input.diff, nodeIds: input.nodeIds });

  return withTransaction(pool, async (client) => {
    const ins = await client.query<ChangePlanRow>(
      `INSERT INTO change_plans (actor_ref, base_rev, graph_rev, diff, impact, digest, state)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, 'PREVIEWED')
       RETURNING *`,
      [
        input.actorRef,
        input.baseRev,
        currentGraphRev,
        JSON.stringify(input.diff),
        JSON.stringify({ nodeCount: input.nodeIds.length, nodeIds: input.nodeIds }),
        digest,
      ],
    );
    const plan = ins.rows[0]!;
    const steps: ChangeStepRow[] = [];
    for (const nodeId of input.nodeIds) {
      const s = await client.query<ChangeStepRow>(
        `INSERT INTO change_steps (change_id, node_id, phase, target_rev, previous_ref, status)
         VALUES ($1, $2, 'APPLY', $3, $4, 'PENDING')
         RETURNING *`,
        [plan.change_id, nodeId, input.baseRev + 1, `rev:${input.baseRev}`],
      );
      steps.push(s.rows[0]!);
    }
    return { plan, steps, currentGraphRev };
  });
}

export async function verifyChangePlan(
  pool: Pool,
  changeId: string,
  previewDigest: string,
): Promise<{ verified: true; plan: ChangePlanRow; steps: ChangeStepRow[] }> {
  const planRes = await pool.query<ChangePlanRow>(`SELECT * FROM change_plans WHERE change_id = $1`, [changeId]);
  const plan = planRes.rows[0];
  if (!plan) throw new OpsV72Error('CHANGE_NOT_FOUND', 'change plan not found', 404);
  if (plan.digest !== previewDigest) {
    throw new OpsV72Error('PREVIEW_DIGEST_MISMATCH', 'change preview digest does not match', 412);
  }
  const stepsRes = await pool.query<ChangeStepRow>(
    `SELECT * FROM change_steps WHERE change_id = $1 ORDER BY node_id ASC`,
    [changeId],
  );
  return { verified: true, plan, steps: stepsRes.rows };
}

export async function applyChangePlan(
  pool: Pool,
  changeId: string,
  input: {
    readonly previewDigest: string;
    readonly currentGraphRev?: number;
    readonly failOnNodeId?: string;
  },
): Promise<{ plan: ChangePlanRow; steps: ChangeStepRow[] }> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<ChangePlanRow>(
      `SELECT * FROM change_plans WHERE change_id = $1 FOR UPDATE`,
      [changeId],
    );
    const plan = locked.rows[0];
    if (!plan) throw new OpsV72Error('CHANGE_NOT_FOUND', 'change plan not found', 404);
    if (plan.digest !== input.previewDigest) {
      throw new OpsV72Error('PREVIEW_DIGEST_MISMATCH', 'change preview digest does not match', 412);
    }
    const graphCountRes = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM nexus_edges`);
    const actualGraphRev = input.currentGraphRev ?? Math.max(1, Number(graphCountRes.rows[0]?.cnt ?? 0) + 1);
    // T70 / F21: if graph bindings changed after preview, reject stale preview with 412.
    if (actualGraphRev !== Number(plan.graph_rev)) {
      throw new OpsV72Error(
        'CHANGE_PREVIEW_STALE',
        'dependency graph changed since preview; re-preview before applying',
        412,
        { previewGraphRev: Number(plan.graph_rev), currentGraphRev: actualGraphRev },
      );
    }

    const stepsRes = await client.query<ChangeStepRow>(
      `SELECT * FROM change_steps WHERE change_id = $1 ORDER BY node_id ASC FOR UPDATE`,
      [changeId],
    );
    let failed = false;
    for (const step of stepsRes.rows) {
      if (input.failOnNodeId && step.node_id === input.failOnNodeId) {
        failed = true;
        await client.query(
          `UPDATE change_steps
              SET status = 'FAILED', check_result = '{"verified":false,"reason":"target_rejected"}'::jsonb
            WHERE change_step_id = $1`,
          [step.change_step_id],
        );
        break;
      }
      await client.query(
        `UPDATE change_steps
            SET status = 'APPLIED', actual_rev = target_rev,
                check_result = '{"verified":true}'::jsonb
          WHERE change_step_id = $1`,
        [step.change_step_id],
      );
    }

    const nextState = failed ? 'FAILED' : 'APPLIED';
    const updPlan = await client.query<ChangePlanRow>(
      `UPDATE change_plans SET state = $2, updated_at = NOW() WHERE change_id = $1 RETURNING *`,
      [changeId, nextState],
    );
    const updatedSteps = await client.query<ChangeStepRow>(
      `SELECT * FROM change_steps WHERE change_id = $1 ORDER BY node_id ASC`,
      [changeId],
    );
    return { plan: updPlan.rows[0]!, steps: updatedSteps.rows };
  });
}

export async function rollbackChangePlan(
  pool: Pool,
  changeId: string,
): Promise<{ plan: ChangePlanRow; rolledBackNodes: string[]; skippedManualNodes: string[] }> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<ChangePlanRow>(
      `SELECT * FROM change_plans WHERE change_id = $1 FOR UPDATE`,
      [changeId],
    );
    const plan = locked.rows[0];
    if (!plan) throw new OpsV72Error('CHANGE_NOT_FOUND', 'change plan not found', 404);
    const stepsRes = await client.query<ChangeStepRow>(
      `SELECT * FROM change_steps WHERE change_id = $1 ORDER BY node_id ASC FOR UPDATE`,
      [changeId],
    );
    const rolledBackNodes: string[] = [];
    const skippedManualNodes: string[] = [];
    for (const s of stepsRes.rows) {
      if (s.status !== 'APPLIED') continue;
      // T70: never overwrite a node that was manually modified after this batch touched it.
      if (s.manual_override_at !== null) {
        skippedManualNodes.push(s.node_id);
        continue;
      }
      await client.query(
        `UPDATE change_steps SET status = 'ROLLED_BACK' WHERE change_step_id = $1`,
        [s.change_step_id],
      );
      rolledBackNodes.push(s.node_id);
    }
    const upd = await client.query<ChangePlanRow>(
      `UPDATE change_plans SET state = 'ROLLED_BACK', updated_at = NOW() WHERE change_id = $1 RETURNING *`,
      [changeId],
    );
    return { plan: upd.rows[0]!, rolledBackNodes, skippedManualNodes };
  });
}

export async function openOrBumpIncident(
  pool: Pool,
  input: {
    readonly fingerprint: string;
    readonly severity?: string;
    readonly ownerRef?: string;
    readonly resourceRefs?: unknown[];
    readonly evidenceItem?: Record<string, unknown>;
    readonly dueAt?: Date;
  },
): Promise<IncidentRow> {
  return withTransaction(pool, async (client) => {
    const existing = await client.query<IncidentRow>(
      `SELECT * FROM incidents
        WHERE fingerprint = $1 AND status IN ('OPEN', 'CLAIMED', 'WAITING', 'REOPENED')
        FOR UPDATE`,
      [input.fingerprint],
    );
    const cur = existing.rows[0];
    if (cur) {
      const nextEvidence = input.evidenceItem ? [...cur.evidence, input.evidenceItem] : cur.evidence;
      const upd = await client.query<IncidentRow>(
        `UPDATE incidents
            SET root_attempts = root_attempts + 1,
                evidence = $2::jsonb,
                due_at = COALESCE($3::timestamptz, due_at),
                updated_at = NOW()
          WHERE incident_id = $1
          RETURNING *`,
        [cur.incident_id, JSON.stringify(nextEvidence), input.dueAt ?? null],
      );
      return upd.rows[0]!;
    }
    const ins = await client.query<IncidentRow>(
      `INSERT INTO incidents
         (fingerprint, severity, owner_ref, resource_refs, evidence, root_attempts, status, due_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, 1, 'OPEN', COALESCE($6::timestamptz, NOW() + INTERVAL '24 hours'))
       RETURNING *`,
      [
        input.fingerprint,
        input.severity ?? 'WARN',
        input.ownerRef ?? 'audit-ops',
        JSON.stringify(input.resourceRefs ?? []),
        JSON.stringify(input.evidenceItem ? [input.evidenceItem] : []),
        input.dueAt ?? null,
      ],
    );
    return ins.rows[0]!;
  });
}

export async function transitionIncident(
  pool: Pool,
  incidentId: string,
  action: 'claim' | 'mute-until' | 'unmute' | 'resolve' | 'reopen' | 'escalate',
  extra: { ownerRef?: string; mutedUntil?: Date } = {},
): Promise<IncidentRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<IncidentRow>(
      `SELECT * FROM incidents WHERE incident_id = $1 FOR UPDATE`,
      [incidentId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new OpsV72Error('INCIDENT_NOT_FOUND', 'incident not found', 404);
    let sql = '';
    let params: unknown[] = [incidentId];
    if (action === 'claim') {
      sql = `UPDATE incidents SET status = 'CLAIMED', owner_ref = $2, updated_at = NOW() WHERE incident_id = $1 RETURNING *`;
      params = [incidentId, extra.ownerRef ?? 'owner'];
    } else if (action === 'mute-until') {
      sql = `UPDATE incidents SET muted_until = $2, updated_at = NOW() WHERE incident_id = $1 RETURNING *`;
      params = [incidentId, (extra.mutedUntil ?? new Date(Date.now() + 3_600_000)).toISOString()];
    } else if (action === 'unmute') {
      sql = `UPDATE incidents SET muted_until = NULL, updated_at = NOW() WHERE incident_id = $1 RETURNING *`;
    } else if (action === 'resolve') {
      sql = `UPDATE incidents SET status = 'RESOLVED', resolved_at = NOW(), updated_at = NOW() WHERE incident_id = $1 RETURNING *`;
    } else if (action === 'reopen') {
      sql = `UPDATE incidents SET status = 'REOPENED', resolved_at = NULL, updated_at = NOW() WHERE incident_id = $1 RETURNING *`;
    } else {
      sql = `UPDATE incidents SET escalation = escalation + 1, status = 'WAITING', updated_at = NOW() WHERE incident_id = $1 RETURNING *`;
    }
    const upd = await client.query<IncidentRow>(sql, params);
    return upd.rows[0]!;
  });
}
