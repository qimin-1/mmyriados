/**
 * Wire frames for `WS /ws/edge`, matching the server's EdgeFrameSchema.
 *
 * Field names are camelCase because the server validates with Zod against those
 * shapes; a mismatch is rejected as INVALID_FRAME.
 */

export interface EdgeHello {
  type: 'EDGE_HELLO';
  deviceId: string;
  deviceType: string;
  version: string;
  capabilities: string[];
  permissionChecklist: Record<string, boolean>;
}

export interface EdgeTelemetryFrame {
  type: 'EDGE_TELEMETRY';
  deviceId: string;
  metrics: Record<string, number | string | null>;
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

export type UpstreamFrame = EdgeHello | EdgeTelemetryFrame | EdgeEventFrame;

export interface EdgeAck {
  type: 'EDGE_ACK';
  idempotencyId: string;
}

export function isAck(value: unknown): value is EdgeAck {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'EDGE_ACK' &&
    typeof (value as { idempotencyId?: unknown }).idempotencyId === 'string'
  );
}
