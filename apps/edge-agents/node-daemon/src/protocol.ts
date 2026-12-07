/**
 * Wire frames for `WS /ws/edge`, matching the server's EdgeFrameSchema exactly.
 *
 * These names are not negotiable: the server validates with Zod and answers
 * INVALID_FRAME to anything else. The daemon previously sent
 * `permissionChecklist` and a nested `metrics` object, both of which the schema
 * rejects — a defect that made every real daemon silent.
 */
import { createHash } from 'node:crypto';

export interface EdgeHello {
  type: 'EDGE_HELLO';
  deviceId: string;
  deviceType: string;
  version: string;
  capabilities: string[];
  /** Server field name. Optional there, but always sent here. */
  permissionHealth: Record<string, boolean>;
}

export interface EdgeTelemetryFrame {
  type: 'EDGE_TELEMETRY';
  deviceId: string;
  cpuPercent?: number;
  memoryUsedRatio?: number;
  batteryPercent?: number;
  diskUsedRatio?: number;
  occurredAt: string;
}

export interface EdgeEventFrame {
  type: 'EDGE_EVENT';
  deviceId: string;
  idempotencyId: string;
  category: 'SMS' | 'APP_NOTIFY' | 'SENSOR';
  sender: string;
  text: string;
  occurredAt: string;
}

/** Server → device: run one whitelisted command. */
export interface EdgeCmdRequest {
  type: 'EDGE_CMD_REQ';
  requestId: string;
  command: string;
  args?: Record<string, unknown>;
}

/** Device → server: the result of one command. */
export interface EdgeCmdResult {
  type: 'EDGE_CMD_RES';
  requestId: string;
  ok: boolean;
  output?: unknown;
  error?: string;
}

export type UpstreamFrame = EdgeHello | EdgeTelemetryFrame | EdgeEventFrame | EdgeCmdResult;

export interface EdgeAck {
  type: 'EDGE_ACK';
  idempotencyId: string;
  duplicate?: boolean;
}

export function isAck(value: unknown): value is EdgeAck {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'EDGE_ACK' &&
    typeof (value as { idempotencyId?: unknown }).idempotencyId === 'string'
  );
}

export function isCmdRequest(value: unknown): value is EdgeCmdRequest {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;
  return (
    frame['type'] === 'EDGE_CMD_REQ' &&
    typeof frame['requestId'] === 'string' &&
    frame['requestId'].length > 0 &&
    typeof frame['command'] === 'string' &&
    frame['command'].length > 0
  );
}

/**
 * Builds an EDGE_EVENT frame with a stable idempotency id.
 *
 * The id is a hash of the content, so the same message observed twice (a
 * re-delivered SMS, a retried notification) collapses to one row server-side.
 */
export function buildEvent(params: {
  deviceId: string;
  category: EdgeEventFrame['category'];
  sender: string;
  text: string;
  occurredAt?: string;
}): EdgeEventFrame {
  const occurredAt = params.occurredAt ?? new Date().toISOString();
  const digest = createHash('sha256')
    .update(params.deviceId)
    .update('\u0000')
    .update(params.category)
    .update('\u0000')
    .update(params.sender)
    .update('\u0000')
    .update(params.text)
    .update('\u0000')
    .update(occurredAt)
    .digest('hex');
  return {
    type: 'EDGE_EVENT',
    deviceId: params.deviceId,
    idempotencyId: digest,
    category: params.category,
    sender: params.sender,
    text: params.text,
    occurredAt,
  };
}
