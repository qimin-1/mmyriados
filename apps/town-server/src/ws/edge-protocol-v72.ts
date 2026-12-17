import { withTransaction } from '@ai-town/kernel-core';
import type { EdgeFrame } from '@ai-town/shared-types';
import type { Pool } from 'pg';
import type WebSocket from 'ws';

/** Sends V7.2 EDGE_WELCOME frame upon verified /ws/edge connection/HELLO. */
export function sendEdgeWelcome(
  socket: WebSocket,
  deviceId: string,
  capabilities: readonly string[] = [],
): void {
  if (socket.readyState !== 1) return;
  socket.send(
    JSON.stringify({
      v: 1,
      type: 'EDGE_WELCOME',
      deviceId,
      serverTime: new Date().toISOString(),
      receiveWindowSec: 30,
      allowedCapabilities: capabilities,
    }),
  );
}

/** Sends V7.2 EDGE_NACK frame instead of silently dropping invalid/rejected payloads. */
export function sendEdgeNack(
  socket: WebSocket,
  reason: string,
  retryable: boolean,
  eventKey?: string,
): void {
  if (socket.readyState !== 1) return;
  socket.send(
    JSON.stringify({
      v: 1,
      type: 'EDGE_NACK',
      reason,
      retryable,
      ...(eventKey ? { eventKey } : {}),
    }),
  );
}

/** Pushes live authorization / telemetry policy updates to an edge socket. */
export function sendEdgePolicyChanged(
  socket: WebSocket,
  deviceId: string,
  policies: Record<string, unknown>,
): void {
  if (socket.readyState !== 1) return;
  socket.send(JSON.stringify({ v: 1, type: 'EDGE_POLICY_CHANGED', deviceId, policies }));
}

/** Sends EDGE_REVOKED before tearing down a revoked device socket. */
export function sendEdgeRevoked(socket: WebSocket, deviceId: string, reason = 'revoked'): void {
  if (socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify({ v: 1, type: 'EDGE_REVOKED', deviceId, reason }));
  } catch {
    // ignore send failure on closing socket
  }
}

/**
 * Transactionally records an inbound EDGE_EVENT into both D66 `edge_events`
 * and `archive_events` BEFORE EDGE_ACK so partial crashes cannot lose downstream visibility (F05).
 */
export async function recordEdgeEventTx(
  pool: Pool,
  deviceId: string,
  deviceType: string,
  frame: Extract<EdgeFrame, { type: 'EDGE_EVENT' }>,
  wrappedText: string,
  scrubbedText: string,
): Promise<{ duplicate: boolean }> {
  if (typeof pool?.connect !== 'function') {
    const receipt = await pool.query(
      `INSERT INTO archive_events (event_category, source_id, is_untrusted_ext, summary_text, payload_json)
       VALUES ($1, $2, TRUE, $3, $4::jsonb)
       ON CONFLICT (source_id, (payload_json->>'idempotencyId')) WHERE event_category LIKE 'EDGE\\_%' DO NOTHING`,
      [
        `EDGE_${frame.category}`,
        deviceId,
        wrappedText.slice(0, 500),
        JSON.stringify({ idempotencyId: frame.idempotencyId, category: frame.category, sender: frame.sender, text: scrubbedText, occurredAt: frame.occurredAt }),
      ],
    );
    return { duplicate: receipt.rowCount === 0 };
  }

  return withTransaction(pool, async (client) => {
    const existing = await client.query<{ instance_id: string }>(
      `SELECT instance_id FROM device_instances WHERE device_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [deviceId],
    );
    let instanceId = existing.rows[0]?.instance_id ?? null;
    if (!instanceId) {
      const ins = await client.query<{ instance_id: string }>(
        `INSERT INTO device_instances (device_id, device_type, label, state, last_seen)
         VALUES ($1::varchar(64), $2::varchar(32), $3::text, 'ACTIVE', NOW())
         RETURNING instance_id`,
        [deviceId, deviceType || 'EDGE_DEVICE', deviceId],
      );
      instanceId = ins.rows[0]?.instance_id ?? null;
    }

    if (instanceId) {
      const eventKey = frame.eventKey ?? frame.idempotencyId;
      const bootId = frame.bootId ?? 'boot-0';
      const seq = frame.seq ?? Math.floor(Date.now() % 1_000_000_000);
      await client.query(
        `INSERT INTO edge_events (instance_id, boot_id, event_key, seq, occurred_at, category, payload_json, quality)
         VALUES ($1::uuid, $2, $3, $4, $5::timestamptz, $6, $7::jsonb, 'FRESH')
         ON CONFLICT DO NOTHING`,
        [
          instanceId,
          bootId,
          eventKey,
          seq,
          frame.occurredAt,
          frame.category,
          JSON.stringify({ sender: frame.sender, text: scrubbedText }),
        ],
      );
    }

    const receipt = await client.query(
      `INSERT INTO archive_events (event_category, source_id, is_untrusted_ext, summary_text, payload_json)
       VALUES ($1, $2, TRUE, $3, $4::jsonb)
       ON CONFLICT (source_id, (payload_json->>'idempotencyId')) WHERE event_category LIKE 'EDGE\\_%' DO NOTHING`,
      [
        `EDGE_${frame.category}`,
        deviceId,
        wrappedText.slice(0, 500),
        JSON.stringify({
          idempotencyId: frame.idempotencyId,
          category: frame.category,
          sender: frame.sender,
          text: scrubbedText,
          occurredAt: frame.occurredAt,
        }),
      ],
    );
    return { duplicate: receipt.rowCount === 0 };
  });
}

/** Handles V7.2 EDGE_JOB_PROGRESS, ASSIST_REQUEST, and ASSIST_RESULT frames. */
export async function handleEdgeV72ControlFrame(
  pool: Pool,
  hub: {
    publishWork(type: string, payload: Record<string, unknown>): void;
    publishAlert(type: string, payload: Record<string, unknown>): void;
    publishScreen(type: string, payload: Record<string, unknown>): void;
  },
  deviceId: string,
  frame: EdgeFrame,
): Promise<boolean> {
  if (frame.type === 'EDGE_JOB_PROGRESS') {
    hub.publishWork('JOB_PROGRESS', {
      resourceRef: `edge-cmd:${frame.commandId ?? frame.requestId ?? deviceId}`,
      deviceId,
      state: 'RUNNING',
      progress: frame.progress,
      reason: frame.stage ?? 'in-progress',
    });
    return true;
  }
  if (frame.type === 'ASSIST_REQUEST') {
    hub.publishAlert('HUMAN_SCREEN_ASSIST', {
      deviceId,
      taskId: frame.taskId ?? null,
      handoffId: frame.handoffId ?? null,
      reason: frame.reason,
    });
    return true;
  }
  if (frame.type === 'ASSIST_RESULT') {
    if (frame.handoffId) {
      await pool
        .query(
          `UPDATE screen_handoffs SET outcome = $2, state = 'DONE', ended_at = NOW() WHERE handoff_id = $1::uuid`,
          [frame.handoffId, frame.outcome],
        )
        .catch(() => undefined);
    }
    hub.publishScreen('CONTROL_CHANGED', {
      deviceId,
      handoffId: frame.handoffId ?? null,
      outcome: frame.outcome,
      approved: frame.approved ?? null,
    });
    return true;
  }
  return false;
}
