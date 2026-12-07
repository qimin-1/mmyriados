import { SYSTEM_CONFIG_DEFAULTS } from '@ai-town/shared-types';

export const MAX_HOP_DEPTH = SYSTEM_CONFIG_DEFAULTS['wakeup.max_hop_depth'];
export const COALESCE_WINDOW_MS = SYSTEM_CONFIG_DEFAULTS['wakeup.coalesce_window_ms'];
export const TOWN_EVENTS_CHANNEL = 'town_events';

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
