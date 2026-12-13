/**
 * The statements the Home Assistant bridge runs.
 *
 * One row per entity, in `perception_hot_states` — the same table the sentinel
 * and the perception panel already read every device from. Two rows can share a
 * device type without sharing a device id, so a bridge does not need a private
 * JSON document: `add (device_id, device_type, latest_metrics)` is a plain
 * upsert with bound parameters and no JSON operators in the statement.
 *
 * That shape also means every entity is independently visible: a stale sensor
 * says so per row, instead of hiding inside one large merged blob.
 */
import type { Pool } from 'pg';

import type { HaStateEvent } from './home-assistant-bridge.js';

/** Device-id prefix for everything this bridge writes. */
export const HA_DEVICE_PREFIX = 'ha:';

/**
 * Records one state change as its own perception row.
 *
 * The metrics object is assembled in JS and bound as a single `$3::jsonb`
 * parameter; nothing from the entity is concatenated into the SQL text.
 */
export async function upsertHaEntityState(
  pool: Pool,
  event: HaStateEvent,
): Promise<void> {
  const metrics: Record<string, unknown> = {
    entityId: event.entityId,
    state: event.state,
    lastChanged: event.lastChanged,
  };
  if (event.friendlyName) metrics['friendlyName'] = event.friendlyName;

  await pool.query(
    `INSERT INTO perception_hot_states
       (device_id, device_type, online_status, latest_metrics, last_seen_at)
     VALUES ($1, 'HOME_ASSISTANT', 'ONLINE', $2::jsonb, NOW())
     ON CONFLICT (device_id) DO UPDATE
     SET online_status = 'ONLINE',
         latest_metrics = EXCLUDED.latest_metrics,
         last_seen_at = NOW()`,
    [`${HA_DEVICE_PREFIX}${event.entityId}`, JSON.stringify(metrics)],
  );
}

/** Marks every entity of the bridge offline when the socket goes away. */
export async function markHaEntitiesOffline(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE perception_hot_states
     SET online_status = 'OFFLINE'
     WHERE device_type = 'HOME_ASSISTANT'
       AND left(device_id, 3) = 'ha:'`,
  );
}

/** Parks a Home Assistant service call for the owner's approval. */
export async function parkHaServiceCall(
  pool: Pool,
  input: {
    approvalId: string;
    requestedBy: string;
    actionSummary: string;
    frozenArgs: Record<string, unknown>;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO approval_requests
       (approval_id, task_id, agent_id, zone_id, risk_category,
        action_summary, frozen_call_args, status, expires_at)
     VALUES ($1, NULL, $2, 'zone.perception', 'PROD_CONFIG', $3, $4::jsonb, 'PENDING',
             NOW() + INTERVAL '12 hours')`,
    [input.approvalId, input.requestedBy, input.actionSummary, JSON.stringify(input.frozenArgs)],
  );
}

/** Every entity the bridge knows about, newest first. */
export async function listHaEntities(
  pool: Pool,
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    `SELECT device_id, online_status, latest_metrics, last_seen_at
     FROM perception_hot_states
     WHERE device_type = 'HOME_ASSISTANT'
     ORDER BY last_seen_at DESC NULLS LAST
     LIMIT 500`,
  );
  return res.rows as Array<Record<string, unknown>>;
}
