/**
 * Wire frames for `WS /ws/edge`, matching the server's EdgeFrameSchema.
 */
import { createHash } from 'node:crypto';

export interface EdgeHello {
  v?: number;
  bootId?: string;
  seq?: number;
  type: 'EDGE_HELLO';
  deviceId: string;
  deviceType: string;
  version: string;
  capabilities: string[];
  /** Server field name. Optional there, but always sent here. */
  permissionHealth: Record<string, boolean>;
}

export interface EdgeTelemetryFrame {
  v?: number;
  bootId?: string;
  seq?: number;
  type: 'EDGE_TELEMETRY';
  deviceId: string;
  cpuPercent?: number;
  memoryUsedRatio?: number;
  batteryPercent?: number;
  diskUsedRatio?: number;
  occurredAt: string;
}

export interface EdgeEventFrame {
  v?: number;
  bootId?: string;
  seq?: number;
  eventKey?: string;
  type: 'EDGE_EVENT';
  deviceId: string;
  idempotencyId: string;
  category: 'SMS' | 'SMS_NOTICE' | 'APP_NOTIFY' | 'SENSOR' | 'LOCAL_STATUS';
  sender: string;
  text: string;
  occurredAt: string;
}

/** Server -> device: run one whitelisted command. */
export interface EdgeCmdRequest {
  type: 'EDGE_CMD_REQ';
  requestId: string;
  command: string;
  args?: Record<string, unknown>;
}

/** Device -> server: the result of one command. */
export interface EdgeCmdResult {
  type: 'EDGE_CMD_RES';
  requestId: string;
  ok: boolean;
  output?: unknown;
  error?: string;
}

export interface EdgeJobProgress {
  v?: number;
  type: 'EDGE_JOB_PROGRESS';
  requestId?: string;
  commandId?: string;
  progress: number;
  stage?: string;
}

export interface AssistRequest {
  v?: number;
  type: 'ASSIST_REQUEST';
  handoffId?: string;
  taskId?: string;
  reason: string;
}

export interface AssistResult {
  v?: number;
  type: 'ASSIST_RESULT';
  handoffId?: string;
  taskId?: string;
  outcome: string;
  approved?: boolean;
}

export interface EdgeWelcome {
  type: 'EDGE_WELCOME';
  deviceId: string;
  serverTime?: string;
  receiveWindowSec?: number;
}

export interface EdgeNack {
  type: 'EDGE_NACK';
  reason: string;
  retryable: boolean;
  eventKey?: string;
}

export interface EdgePolicyChanged {
  type: 'EDGE_POLICY_CHANGED';
  deviceId: string;
  policies: Record<string, unknown>;
}

export interface EdgeRevoked {
  type: 'EDGE_REVOKED';
  deviceId?: string;
  reason?: string;
}

export type UpstreamFrame =
  | EdgeHello
  | EdgeTelemetryFrame
  | EdgeEventFrame
  | EdgeCmdResult
  | EdgeJobProgress
  | AssistRequest
  | AssistResult;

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

export function isWelcome(value: unknown): value is EdgeWelcome {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'EDGE_WELCOME'
  );
}

export function isNack(value: unknown): value is EdgeNack {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'EDGE_NACK' &&
    typeof (value as { reason?: unknown }).reason === 'string'
  );
}

export function isPolicyChanged(value: unknown): value is EdgePolicyChanged {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'EDGE_POLICY_CHANGED'
  );
}

export function isRevoked(value: unknown): value is EdgeRevoked {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'EDGE_REVOKED'
  );
}

export function isAssistRequest(value: unknown): value is AssistRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'ASSIST_REQUEST' &&
    typeof (value as { reason?: unknown }).reason === 'string'
  );
}

/**
 * Builds an EDGE_EVENT frame with a stable idempotency id.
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
    v: 1,
    type: 'EDGE_EVENT',
    deviceId: params.deviceId,
    idempotencyId: digest,
    eventKey: digest,
    category: params.category,
    sender: params.sender,
    text: params.text,
    occurredAt,
  };
}
