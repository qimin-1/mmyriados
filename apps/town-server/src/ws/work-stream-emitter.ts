import type { FastifyInstance } from 'fastify';
import type { TownWebSocketHub } from './town-hub.js';

export const WORK_EVENT_TYPES = [
  'TASK_CHANGED',
  'JOB_PROGRESS',
  'GOAL_REVIEW_DUE',
  'BUILD_CHANGED',
  'CHANGE_UPDATED',
  'DEVICE_CHANGED',
  'BACKUP_PROGRESS',
  'INTAKE_CHANGED',
  'CAPABILITY_WAIT_CHANGED',
  'INTENT_CHANGED',
  'DELIVERY_CHANGED',
  'RESTORE_SCOPE_CHANGED',
  'DECISION_CHANGED',
  'READINESS_CHANGED',
  'INPUT_FROZEN',
  'HANDOVER_CHANGED',
  'EXPECTED_RUN_CHANGED',
  'CONFLICT_CHANGED',
] as const;

export type WorkEventType = (typeof WORK_EVENT_TYPES)[number];

export interface WorkEventPayload {
  readonly resourceRef: string;
  readonly version?: number | string;
  readonly state: string;
  readonly progress?: number | null;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly nextCheck?: string;
  readonly evidenceRef?: string;
  readonly [key: string]: unknown;
}

/** Emits a structured V7.2 Ch. 17.1 `town.work.stream` frame through `TownWebSocketHub`. */
export function emitWorkEvent(
  hub: Pick<TownWebSocketHub, 'publishWork'> | undefined,
  type: WorkEventType,
  payload: WorkEventPayload,
): void {
  if (!hub || typeof hub.publishWork !== 'function') return;
  hub.publishWork(type, payload as Record<string, unknown>);
}

const PATH_TO_WORK_EVENT: ReadonlyArray<readonly [RegExp, WorkEventType]> = [
  [/^\/api\/business-intents/, 'INTENT_CHANGED'],
  [/^\/api\/deliveries/, 'DELIVERY_CHANGED'],
  [/^\/api\/handover-receipts/, 'HANDOVER_CHANGED'],
  [/^\/api\/input-snapshots/, 'INPUT_FROZEN'],
  [/^\/api\/resource-conflicts/, 'CONFLICT_CHANGED'],
  [/^\/api\/jobs/, 'JOB_PROGRESS'],
  [/^\/api\/waits/, 'CAPABILITY_WAIT_CHANGED'],
  [/^\/api\/intakes/, 'INTAKE_CHANGED'],
  [/^\/api\/decision-items/, 'DECISION_CHANGED'],
  [/^\/api\/expected-runs/, 'EXPECTED_RUN_CHANGED'],
  [/^\/api\/campaigns/, 'GOAL_REVIEW_DUE'],
  [/^\/api\/runs/, 'TASK_CHANGED'],
  [/^\/api\/tasks/, 'TASK_CHANGED'],
  [/^\/api\/foundry/, 'BUILD_CHANGED'],
  [/^\/api\/zones\/[^/]+\/releases/, 'READINESS_CHANGED'],
  [/^\/api\/capability-readiness/, 'READINESS_CHANGED'],
  [/^\/api\/changes/, 'CHANGE_UPDATED'],
  [/^\/api\/devices/, 'DEVICE_CHANGED'],
  [/^\/api\/backups/, 'BACKUP_PROGRESS'],
  [/^\/api\/restore-cases/, 'RESTORE_SCOPE_CHANGED'],
];

export function routePathToWorkEvent(urlPath: string): WorkEventType | null {
  const clean = urlPath.split('?')[0] ?? urlPath;
  const normalized = clean.startsWith('/api/v1/') ? '/api/' + clean.slice(8) : clean;
  for (const [pattern, eventType] of PATH_TO_WORK_EVENT) {
    if (pattern.test(normalized)) return eventType;
  }
  return null;
}

/** Registers an `onResponse` bridge emitting `town.work.stream` frames for 2xx HTTP mutations. */
export function registerWorkStreamBridge(
  app: FastifyInstance,
  hub: Pick<TownWebSocketHub, 'publishWork'> | undefined,
): void {
  if (!hub) return;
  app.addHook('onResponse', async (request, reply) => {
    if (request.method === 'GET' || reply.statusCode < 200 || reply.statusCode >= 300) return;
    const eventType = routePathToWorkEvent(request.url ?? '/');
    if (!eventType) return;
    emitWorkEvent(hub, eventType, {
      resourceRef: (request.url ?? '/').split('?')[0] ?? '/',
      state: `HTTP_${reply.statusCode}`,
      reason: `${request.method} ${request.url ?? '/'}`,
    });
  });
}
