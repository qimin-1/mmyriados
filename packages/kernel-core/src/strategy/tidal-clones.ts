import { randomUUID } from 'node:crypto';
import {
  type AgentLifecycleState,
  cfg,
  onRuntimeConfigChange,
} from '@ai-town/shared-types';
import type { PgQueryable } from '../fsm/state-machine.js';

export let MAX_TIDAL_CLONES = cfg('workforce.max_tidal_clones');

export class TidalCloneLimitError extends Error {
  constructor(
    public readonly currentActive: number,
    public readonly requested: number,
    public readonly maxClones: number = MAX_TIDAL_CLONES,
  ) {
    super(
      `Tidal clone limit exceeded: active=${currentActive}, requested=${requested}, max=${maxClones}`,
    );
    this.name = 'TidalCloneLimitError';
  }
}

export interface SpawnClonesInput {
  readonly templateAgentId: string;
  readonly count: number;
  readonly targetZoneId?: string | null;
  readonly taskId?: string | null;
  readonly maxClones?: number;
}

export interface TidalCloneRecord {
  readonly agentId: string;
  readonly displayName: string;
  readonly role: string;
  readonly ministryGroup: string | null;
  readonly parentTemplateAgentId: string;
  readonly isEphemeralClone: boolean;
  readonly homeZoneId: string;
  readonly currentZoneId: string;
  readonly lifecycleState: AgentLifecycleState;
  readonly activeTaskId: string | null;
  readonly createdAt: Date;
}

interface AgentTemplateRow {
  agent_id: string;
  display_name: string;
  role: string;
  ministry_group: string | null;
  parent_template_agent_id: string | null;
  is_ephemeral_clone: boolean;
  home_zone_id: string;
  current_zone_id: string;
  lifecycle_state: AgentLifecycleState;
  active_task_id: string | null;
  routing_tag: string;
  preferred_model_id: string | null;
  persona_card: string;
  avatar_visual_config: Record<string, unknown>;
  created_at: Date | string;
}

function mapCloneRow(row: AgentTemplateRow): TidalCloneRecord {
  return {
    agentId: row.agent_id,
    displayName: row.display_name,
    role: row.role,
    ministryGroup: row.ministry_group,
    parentTemplateAgentId: row.parent_template_agent_id ?? row.agent_id,
    isEphemeralClone: Boolean(row.is_ephemeral_clone),
    homeZoneId: row.home_zone_id,
    currentZoneId: row.current_zone_id,
    lifecycleState: row.lifecycle_state,
    activeTaskId: row.active_task_id,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  };
}

/**
 * Pure guard enforcing the 10-clone concurrency ceiling (`workforce.max_tidal_clones = 10`).
 */
export function assertCloneCapacity(
  currentActiveClones: number,
  requestedCount: number,
  maxClones: number = MAX_TIDAL_CLONES,
): void {
  if (!Number.isInteger(requestedCount) || requestedCount < 1) {
    throw new Error(`requestedCount must be a positive integer, got ${requestedCount}`);
  }
  if (currentActiveClones + requestedCount > maxClones) {
    throw new TidalCloneLimitError(currentActiveClones, requestedCount, maxClones);
  }
}

/**
 * Manages temporary tidal clones (`agents.is_ephemeral_clone = true`) capped at 10 active clones.
 */
export class TidalCloneService {
  async spawnClones(
    client: PgQueryable,
    input: SpawnClonesInput,
  ): Promise<TidalCloneRecord[]> {
    const maxClones = input.maxClones ?? MAX_TIDAL_CLONES;

    const templateRes = await client.query<AgentTemplateRow>(
      `SELECT * FROM agents WHERE agent_id = $1`,
      [input.templateAgentId],
    );
    const template = templateRes.rows[0];
    if (!template) {
      throw new Error(`Template agent not found: ${input.templateAgentId}`);
    }
    if (template.is_ephemeral_clone) {
      throw new Error(`Cannot spawn tidal clones from an ephemeral clone (${input.templateAgentId})`);
    }

    /*
     * Only live clones count toward the ceiling.
     *
     * Retirement sets `archived_at` and leaves the row, so counting every clone meant
     * ten retirements permanently blocked the tide from coming back in — the capacity
     * check saw a full roster of agents that no longer exist.
     */
    const activeRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM agents
        WHERE is_ephemeral_clone = TRUE AND archived_at IS NULL`,
    );
    const activeCount = Number(activeRes.rows[0]?.cnt ?? 0);
    assertCloneCapacity(activeCount, input.count, maxClones);

    const created: TidalCloneRecord[] = [];
    const initialState: AgentLifecycleState = input.targetZoneId ? 'DISPATCHED' : 'IDLE';

    for (let i = 0; i < input.count; i++) {
      const suffix = randomUUID().slice(0, 8);
      const cloneId = `${template.agent_id}__clone_${suffix}`;
      const displayName = `${template.display_name} [Clone ${i + 1}]`;
      const inserted = await client.query<AgentTemplateRow>(
        `INSERT INTO agents (
           agent_id, display_name, role, ministry_group,
           parent_template_agent_id, is_ephemeral_clone,
           home_zone_id, current_zone_id, pinned_zone_id, waiting_for_zone_id,
           wait_priority, queued_since, lifecycle_state, active_task_id,
           routing_tag, preferred_model_id, persona_card, avatar_visual_config
         ) VALUES (
           $1, $2, $3, $4,
           $5, TRUE,
           $6, $6, $7, $7,
           50, $8, $9, $10,
           $11, $12, $13, $14::jsonb
         )
         RETURNING *`,
        [
          cloneId,
          displayName,
          template.role,
          template.ministry_group,
          template.agent_id,
          template.home_zone_id,
          input.targetZoneId ?? null,
          input.targetZoneId ? new Date() : null,
          initialState,
          input.taskId ?? null,
          template.routing_tag,
          template.preferred_model_id,
          template.persona_card,
          JSON.stringify(template.avatar_visual_config ?? {}),
        ],
      );
      created.push(mapCloneRow(inserted.rows[0]!));
    }

    return created;
  }

  /**
   * Retire and destroy an ephemeral clone after reassigning any dangling task references
   * back to its parent template agent.
   */
  async retireClone(client: PgQueryable, cloneAgentId: string): Promise<boolean> {
    const existingRes = await client.query<{
      agent_id: string;
      is_ephemeral_clone: boolean;
      parent_template_agent_id: string | null;
    }>(
      `SELECT agent_id, is_ephemeral_clone, parent_template_agent_id
       FROM agents
       WHERE agent_id = $1
       FOR UPDATE`,
      [cloneAgentId],
    );
    const row = existingRes.rows[0];
    if (!row) {
      return false;
    }
    if (!row.is_ephemeral_clone) {
      throw new Error(`Agent ${cloneAgentId} is not an ephemeral tidal clone`);
    }

    await client.query(
      `UPDATE tasks
       SET assigned_agent_id = CASE
             WHEN assigned_agent_id = $1 THEN $2
             ELSE assigned_agent_id
           END,
           reviewer_agent_id = CASE
             WHEN reviewer_agent_id = $1 THEN $2
             ELSE reviewer_agent_id
           END
       WHERE assigned_agent_id = $1 OR reviewer_agent_id = $1`,
      [cloneAgentId, row.parent_template_agent_id],
    );

    await client.query(
      `UPDATE zone_leases
       SET released_at = COALESCE(released_at, NOW())
       WHERE agent_id = $1`,
      [cloneAgentId],
    );
    await client.query(`DELETE FROM zone_leases WHERE agent_id = $1`, [cloneAgentId]);
    await client.query(`UPDATE agent_schedules SET creator_agent_id = $2 WHERE creator_agent_id = $1`, [
      cloneAgentId,
      row.parent_template_agent_id,
    ]);
    await client.query(`DELETE FROM agent_schedules WHERE target_agent_id = $1`, [cloneAgentId]);

    /*
     * Soft-archive the clone; never delete the row.
     *
     * `zone_leases.agent_id`, `tasks.assigned_agent_id` and
     * `campaign_blackboards.author_agent_id` reference `agents(agent_id)` with
     * the default NO ACTION, so `DELETE FROM agents` raises 23503 as soon as any
     * lease or task still points here. Worse, `agent_activation_logs.agent_id`
     * is ON DELETE CASCADE, so a delete that did succeed would silently erase
     * the clone's token spend and activation history — exactly the numbers the
     * war report reconciles against.
     *
     * The row therefore stays and `archived_at` marks it retired; the roster,
     * the 3D scene and the pixel app all filter on that column.
     */
    const archived = await client.query(
      `UPDATE agents
          SET lifecycle_state     = 'IDLE',
              active_task_id      = NULL,
              pinned_zone_id      = NULL,
              waiting_for_zone_id = NULL,
              queued_since        = NULL,
              archived_at         = NOW()
        WHERE agent_id = $1 AND is_ephemeral_clone = TRUE AND archived_at IS NULL`,
      [cloneAgentId],
    );
    return (archived.rowCount ?? 0) > 0;
  }

  async listActiveClones(
    client: PgQueryable,
    templateAgentId?: string,
  ): Promise<TidalCloneRecord[]> {
    // Archived clones stay in the table for history; they are not active.
    const res = templateAgentId
      ? await client.query<AgentTemplateRow>(
          `SELECT * FROM agents
           WHERE is_ephemeral_clone = TRUE AND archived_at IS NULL AND parent_template_agent_id = $1
           ORDER BY created_at ASC`,
          [templateAgentId],
        )
      : await client.query<AgentTemplateRow>(
          `SELECT * FROM agents
           WHERE is_ephemeral_clone = TRUE AND archived_at IS NULL
           ORDER BY created_at ASC`,
        );
    return res.rows.map(mapCloneRow);
  }
}

/**
 * Keeps the exported values in step with `system_configs`.
 *
 * They are captured at import time because callers use them as values,
 * so a snapshot published later has to write them again.
 */
function refreshFromRuntimeConfig(): void {
  MAX_TIDAL_CLONES = cfg('workforce.max_tidal_clones');
}
onRuntimeConfigChange(refreshFromRuntimeConfig);
