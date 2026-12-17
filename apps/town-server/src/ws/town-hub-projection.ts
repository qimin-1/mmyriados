import type { WsChannel, WsEnvelope } from '@ai-town/shared-types';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { appendWorldEvent } from '../services/replay-backup-service.js';

const MIN_PULSE_MS = 100;
const MAX_PULSE_MS = 2000;
const SENSOR_WRAPPER_RE = /<\/?UNTRUSTED_SENSOR_DATA>/g;

/** Clamps a requested CyberPulse interval into the [100ms, 2000ms] safe range. */
export function clampPulseMs(raw: unknown, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(MAX_PULSE_MS, Math.max(MIN_PULSE_MS, Math.round(parsed)));
}

/** Removes the model-facing untrusted marker from text shown to the owner. */
export function stripSensorWrapper(value: string): string {
  return value.replace(SENSOR_WRAPPER_RE, '').trim();
}

function scrubValue(scrubber: { scrub(v: string): string }, val: unknown): unknown {
  if (typeof val === 'string') return scrubber.scrub(val);
  if (Array.isArray(val)) return val.map((item) => scrubValue(scrubber, item));
  if (val && typeof val === 'object') return scrubRecord(scrubber, val as Record<string, unknown>);
  return val;
}

/** Deep-scrubs sensitive secrets inside a telemetry or WS payload record. */
export function scrubRecord(
  scrubber: { scrub(v: string): string },
  obj: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = scrubValue(scrubber, v);
  }
  return out;
}

/** Projects authoritative WS business events into D75 world_events best-effort. */
export function projectWorldEvent(pool: Pool | undefined, channel: WsChannel, envelope: WsEnvelope): void {
  if (typeof pool?.query !== 'function') return;
  const payload = envelope.payload ?? {};
  const entityRef = String(
    payload['resourceRef'] ??
      payload['taskId'] ??
      payload['zoneId'] ??
      payload['agentId'] ??
      payload['approvalId'] ??
      payload['incidentId'] ??
      channel,
  );
  const sourceZoneId = typeof payload['zoneId'] === 'string' ? payload['zoneId'] : null;
  void appendWorldEvent(pool, {
    sourceKey: `ws:${channel}:${envelope.seq}:${envelope.type}`,
    type: envelope.type,
    entityRef,
    payload,
    sourceZoneId,
  }).catch(() => undefined);
}

/** Handles inbound `/ws/town` client frames (PING, HELLO -> HELLO_ACK, RESYNC). */
export async function handleTownClientMessage(
  pool: Pool | undefined,
  socket: WebSocket,
  nextEnvelope: (channel: WsChannel, type: string, payload: Record<string, unknown>) => WsEnvelope,
  buildSnapshot: () => Promise<Record<string, unknown>>,
  rawText: string,
): Promise<void> {
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawText) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    parsed = raw as Record<string, unknown>;
  } catch {
    return;
  }

  const msgType = String(parsed['type'] ?? '');
  if (msgType === 'PING') {
    socket.send(JSON.stringify(nextEnvelope('town.visual.stream', 'PONG', {})));
    return;
  }

  if (msgType === 'HELLO') {
    let epoch = '1';
    let worldSeq = '0';
    if (typeof pool?.query === 'function') {
      const ctrl = await pool
        .query<{ epoch: string }>(`SELECT epoch::text FROM town_control WHERE town_id = 'default'`)
        .catch(() => ({ rows: [] as Array<{ epoch: string }> }));
      if (ctrl.rows[0]?.epoch) epoch = ctrl.rows[0].epoch;
      const ev = await pool
        .query<{ max_seq: string }>(`SELECT COALESCE(MAX(world_seq), 0)::text AS max_seq FROM world_events`)
        .catch(() => ({ rows: [{ max_seq: '0' }] }));
      worldSeq = ev.rows[0]?.max_seq ?? '0';
    }
    socket.send(
      JSON.stringify(
        nextEnvelope('town.visual.stream', 'HELLO_ACK', {
          protocolVersion: '7.2',
          epoch,
          worldSeq,
          channels: [
            'town.visual.stream',
            'town.cyberpulse.stream',
            'town.chat.stream',
            'town.alert.stream',
            'town.work.stream',
            'town.screen.stream',
          ],
        }),
      ),
    );
    return;
  }

  if (msgType === 'RESYNC') {
    const sinceSeq = Number(parsed['sinceSeq'] ?? parsed['lastSeq'] ?? 0);
    if (typeof pool?.query === 'function' && Number.isFinite(sinceSeq) && sinceSeq > 0) {
      const missed = await pool
        .query<{ world_seq: string; type: string; payload: Record<string, unknown>; created_at: string }>(
          `SELECT world_seq::text, type, payload, created_at::text
             FROM world_events
            WHERE world_seq > $1
            ORDER BY world_seq ASC
            LIMIT 100`,
          [sinceSeq],
        )
        .catch(() => ({ rows: [] as Array<{ world_seq: string; type: string; payload: Record<string, unknown>; created_at: string }> }));
      if (missed.rows.length > 0 && missed.rows.length < 100) {
        for (const row of missed.rows) {
          socket.send(JSON.stringify(nextEnvelope('town.work.stream', row.type, { ...row.payload, worldSeq: row.world_seq })));
        }
        return;
      }
    }
    const snap = await buildSnapshot().catch(() => null);
    if (snap) {
      socket.send(JSON.stringify(nextEnvelope('town.visual.stream', 'WORLD_SNAPSHOT', snap)));
    }
  }
}
