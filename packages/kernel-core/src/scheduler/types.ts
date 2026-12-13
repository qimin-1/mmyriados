import {
  cfg,
  onRuntimeConfigChange,
} from '@ai-town/shared-types';

export let MAX_HOP_DEPTH = cfg('wakeup.max_hop_depth');
export let COALESCE_WINDOW_MS = cfg('wakeup.coalesce_window_ms');
export const TOWN_EVENTS_CHANNEL = 'town_events';

/**
 * Delivery attempts before an event that keeps failing is dead-lettered.
 *
 * Small on purpose: each attempt already backs off exponentially, so five tries
 * span roughly half a minute of transient trouble. Beyond that the failure is
 * structural and retrying only delays the alert an operator needs.
 */
export const MAX_DELIVERY_ATTEMPTS = 5;

export type EventQueueStatus = 'PENDING' | 'PROCESSING' | 'DONE' | 'DEAD_LETTER';

export interface EnqueueEventInput {
  readonly eventType: string;
  readonly targetAgentId?: string | null;
  readonly coalesceKey?: string | null;
  readonly correlationId?: string;
  readonly hopDepth?: number;
  readonly priority?: number;
  readonly payload?: Record<string, unknown>;
  readonly availableAt?: Date;
  readonly urgent?: boolean;
  readonly urgency?: 'NORMAL' | 'URGENT';
}

export interface EnqueueEventResult {
  readonly eventId: number;
  readonly correlationId: string;
  readonly enqueued: boolean;
  readonly coalesced: boolean;
  readonly deadLettered: boolean;
  readonly reason?: 'MAX_HOP_DEPTH_EXCEEDED';
}

export interface QueuedEventRecord {
  readonly eventId: number;
  readonly eventType: string;
  readonly targetAgentId: string | null;
  readonly coalesceKey: string | null;
  readonly correlationId: string;
  readonly hopDepth: number;
  readonly priority: number;
  readonly payload: Record<string, unknown>;
  readonly status: EventQueueStatus;
  readonly availableAt: Date;
  readonly processedAt: Date | null;
  readonly createdAt: Date;
  /**
   * The claim this record was handed out under.
   *
   * Settlement passes it back so a row re-claimed by a newer generation is left
   * alone; absent means "not claimed through this path".
   */
  readonly claimGeneration?: number;
}

export interface DeadLetterAlert {
  readonly eventId: number;
  readonly eventType: string;
  readonly targetAgentId: string | null;
  readonly correlationId: string;
  readonly hopDepth: number;
  readonly maxHopDepth: number;
  readonly reason: string;
}

export interface EventQueueSchedulerOptions {
  readonly maxHopDepth?: number;
  readonly coalesceWindowMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxDeliveryAttempts?: number;
  readonly onDeadLetterAlert?: (alert: DeadLetterAlert) => void | Promise<void>;
}

export interface OrphanRecoveryResult {
  readonly recoveredAgents: readonly string[];
  readonly releasedLeases: number;
  readonly requeuedProcessingEvents: number;
}

/**
 * Pure circuit-breaker check: returns `true` when `hopDepth` exceeds `maxHopDepth` (default 8).
 */
export function isHopDepthBreakerTripped(
  hopDepth: number,
  maxHopDepth: number = MAX_HOP_DEPTH,
): boolean {
  return hopDepth > maxHopDepth;
}

/**
 * Return `true` when an enqueue request should bypass the 3000ms coalesce window.
 */
export function isUrgentBypass(
  input: Pick<EnqueueEventInput, 'urgent' | 'urgency' | 'eventType'>,
): boolean {
  return (
    input.urgent === true ||
    input.urgency === 'URGENT' ||
    input.eventType === 'USER_DIRECTIVE'
  );
}

/**
 * Keeps the exported values in step with `system_configs`.
 *
 * They are captured at import time because callers use them as values,
 * so a snapshot published later has to write them again.
 */
function refreshFromRuntimeConfig(): void {
  MAX_HOP_DEPTH = cfg('wakeup.max_hop_depth');
  COALESCE_WINDOW_MS = cfg('wakeup.coalesce_window_ms');
}
onRuntimeConfigChange(refreshFromRuntimeConfig);
