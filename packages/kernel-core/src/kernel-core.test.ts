import { describe, expect, it } from 'vitest';
import {
  assertValidTransition,
  computeTransitionPatch,
  InvalidAgentTransitionError,
  type AgentCoordinateSnapshot,
} from './fsm/index.js';
import {
  EventQueueScheduler,
  isHopDepthBreakerTripped,
  isUrgentBypass,
} from './scheduler/index.js';
import {
  assertScheduleGuardrails,
  ChronoGuardrailError,
  computeBackoffUpdate,
  computeDailyBaselinePulseSlots,
  estimateMinCronIntervalMinutes,
  getZonedDateParts,
  nextCronRunAfter,
} from './chrono/index.js';
import {
  assertCanAppendWarRoomRound,
  assertCloneCapacity,
  TidalCloneLimitError,
  WarRoomMaxRoundsError,
} from './strategy/index.js';

describe('FSM state machine & dual-coordinate queue', () => {
  it('validates allowed transitions and rejects illegal jumps', () => {
    expect(() => assertValidTransition('IDLE', 'DISPATCHED')).not.toThrow();
    expect(() => assertValidTransition('ACTIVE_STEP', 'WAITING_ASYNC')).not.toThrow();
    expect(() => assertValidTransition('WAITING_ASYNC', 'DISPATCHED')).not.toThrow();
    expect(() => assertValidTransition('VERIFY_PENDING', 'IDLE')).not.toThrow();

    expect(() => assertValidTransition('IDLE', 'ACTIVE_STEP')).toThrow(
      InvalidAgentTransitionError,
    );
    expect(() => assertValidTransition('SUSPENDED_QUOTA', 'ACTIVE_STEP')).toThrow(
      InvalidAgentTransitionError,
    );
  });

  it('enforces wait_priority = 100 and preserves pinned_zone_id when resuming from WAITING_ASYNC / SUSPENDED_*', () => {
    const baseAgent: AgentCoordinateSnapshot = {
      agentId: 'worker-1',
      lifecycleState: 'ACTIVE_STEP',
      homeZoneId: 'zone.citadel',
      currentZoneId: 'zone.foundry',
      pinnedZoneId: 'zone.foundry',
      waitingForZoneId: null,
      waitPriority: 50,
      queuedSince: null,
      activeTaskId: '11111111-1111-4111-8111-111111111111',
      lastActiveAt: null,
    };

    for (const suspendedState of [
      'WAITING_ASYNC',
      'SUSPENDED_QUOTA',
      'SUSPENDED_APPROVAL',
      'SUSPENDED_HUMAN_ASSIST',
    ] as const) {
      const suspended = computeTransitionPatch(baseAgent, suspendedState);
      expect(suspended.pinnedZoneId).toBe('zone.foundry');

      const resumed = computeTransitionPatch(suspended, 'DISPATCHED');
      expect(resumed.lifecycleState).toBe('DISPATCHED');
      expect(resumed.waitPriority).toBe(100);
      expect(resumed.pinnedZoneId).toBe('zone.foundry');
      expect(resumed.waitingForZoneId).toBe('zone.foundry');
      expect(resumed.queuedSince).toBeInstanceOf(Date);
    }
  });

  it('clears pinned_zone_id, waiting_for_zone_id, and returns current_zone_id to home_zone_id on IDLE', () => {
    const active: AgentCoordinateSnapshot = {
      agentId: 'worker-2',
      lifecycleState: 'VERIFY_PENDING',
      homeZoneId: 'zone.citadel',
      currentZoneId: 'zone.depot',
      pinnedZoneId: 'zone.depot',
      waitingForZoneId: null,
      waitPriority: 100,
      queuedSince: null,
      activeTaskId: '22222222-2222-4222-8222-222222222222',
      lastActiveAt: null,
    };

    const done = computeTransitionPatch(active, 'IDLE');
    expect(done.currentZoneId).toBe('zone.citadel');
    expect(done.pinnedZoneId).toBeNull();
    expect(done.waitingForZoneId).toBeNull();
    expect(done.waitPriority).toBe(50);
    expect(done.queuedSince).toBeNull();
    expect(done.activeTaskId).toBeNull();
  });
});

describe('EventQueueScheduler hop circuit breaker & urgent bypass', () => {
  it('trips max_hop_depth = 8 hard breaker only when hop_depth > 8', () => {
    expect(isHopDepthBreakerTripped(0)).toBe(false);
    expect(isHopDepthBreakerTripped(8)).toBe(false);
    expect(isHopDepthBreakerTripped(9)).toBe(true);
    expect(isHopDepthBreakerTripped(12)).toBe(true);
  });

  it('identifies URGENT and USER_DIRECTIVE bypasses', () => {
    expect(isUrgentBypass({ eventType: 'TASK_DISPATCH' })).toBe(false);
    expect(isUrgentBypass({ eventType: 'TASK_DISPATCH', urgent: true })).toBe(true);
    expect(isUrgentBypass({ eventType: 'TASK_DISPATCH', urgency: 'URGENT' })).toBe(true);
    expect(isUrgentBypass({ eventType: 'USER_DIRECTIVE' })).toBe(true);
  });

  it('writes DEAD_LETTER and emits alert when enqueueEvent exceeds max_hop_depth = 8', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const alerts: unknown[] = [];

    const fakeClient = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params });
        if (sql.includes('INSERT INTO event_queue')) {
          return { rows: [{ event_id: 901 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const scheduler = new EventQueueScheduler({
      onDeadLetterAlert: (alert) => {
        alerts.push(alert);
      },
    });

    const result = await scheduler.enqueueEvent(
      fakeClient as unknown as import('pg').PoolClient,
      {
        eventType: 'NEXUS_CASCADE',
        targetAgentId: 'worker-1',
        hopDepth: 9,
      },
    );

    expect(result.enqueued).toBe(false);
    expect(result.deadLettered).toBe(true);
    expect(result.reason).toBe('MAX_HOP_DEPTH_EXCEEDED');
    expect(queries[0]?.sql).toContain("'DEAD_LETTER'");
    expect(alerts).toHaveLength(1);
  });
});

describe('cron.ts explicit IANA timezone & DST resolution', () => {
  it('computes strictly-greater next run in Asia/Shanghai', () => {
    // 2026-06-01T01:00:00Z === 2026-06-01 09:00:00 Asia/Shanghai
    const exactNineAm = new Date('2026-06-01T01:00:00.000Z');
    const next = nextCronRunAfter('0 9 * * *', 'Asia/Shanghai', exactNineAm);
    expect(next.toISOString()).toBe('2026-06-02T01:00:00.000Z');

    const oneSecBefore = new Date('2026-06-01T00:59:59.000Z');
    const sameDay = nextCronRunAfter('0 9 * * *', 'Asia/Shanghai', oneSecBefore);
    expect(sameDay.toISOString()).toBe('2026-06-01T01:00:00.000Z');
  });

  it('handles historical Asia/Shanghai DST spring-forward gap cleanly (1991-04-14)', () => {
    // On 1991-04-14 in Asia/Shanghai, 02:00 jumped to 03:00 (02:30 did not exist)
    const beforeGap = new Date('1991-04-13T17:50:00.000Z'); // 1991-04-14 01:50 CST
    const next = nextCronRunAfter('30 2 * * *', 'Asia/Shanghai', beforeGap);
    const parts = getZonedDateParts(next, 'Asia/Shanghai');
    expect(parts.day).toBe(15);
    expect(parts.hour).toBe(2);
    expect(parts.minute).toBe(30);
  });

  it('skips nonexistent spring-forward wall time cleanly in America/New_York', () => {
    // 2026-03-08 02:00 -> 03:00 EDT in America/New_York
    const beforeSpringForward = new Date('2026-03-08T06:50:00.000Z'); // 01:50 EST
    const skippedGap = nextCronRunAfter('30 2 * * *', 'America/New_York', beforeSpringForward);
    expect(skippedGap.toISOString()).toBe('2026-03-09T06:30:00.000Z'); // 2026-03-09 02:30 EDT

    const everyHalfHour = nextCronRunAfter('*/30 * * * *', 'America/New_York', beforeSpringForward);
    expect(everyHalfHour.toISOString()).toBe('2026-03-08T07:00:00.000Z'); // 03:00 EDT
  });

  it('advances cleanly across DST fall-back fold without looping', () => {
    // 2026-11-01 01:30 occurs at 05:30Z (EDT) and 06:30Z (EST)
    const firstOccurrence = new Date('2026-11-01T05:30:00.000Z');
    const secondOccurrence = nextCronRunAfter('30 1 * * *', 'America/New_York', firstOccurrence);
    expect(secondOccurrence.toISOString()).toBe('2026-11-01T06:30:00.000Z');
  });
});

describe('AutonomousChronoEngine guardrails, pulses, and backoff', () => {
  it('generates baseline daily pulses (09:00, 14:30, 21:00) in Asia/Shanghai with jitter', () => {
    const ref = new Date('2026-06-15T00:00:00.000Z'); // 08:00 CST
    const slots = computeDailyBaselinePulseSlots(
      ref,
      'Asia/Shanghai',
      ['09:00', '14:30', '21:00'],
      10,
      () => 0.75, // (0.75 * 2 - 1) * 10 = +5m
    );
    expect(slots).toHaveLength(3);
    expect(slots.map((s) => s.baselineLabel)).toEqual(['09:00', '14:30', '21:00']);
    expect(slots[0]!.jitterMinutes).toBe(5);
    expect(slots[0]!.nominalAt.toISOString()).toBe('2026-06-15T01:00:00.000Z');
    expect(slots[0]!.jitteredAt.toISOString()).toBe('2026-06-15T01:05:00.000Z');
  });

  it('enforces 30m min cron, 5m min delay, and 10-timer per zone cap', () => {
    expect(estimateMinCronIntervalMinutes('*/30 * * * *', 'Asia/Shanghai')).toBe(30);
    expect(estimateMinCronIntervalMinutes('*/15 * * * *', 'Asia/Shanghai')).toBe(15);

    expect(() =>
      assertScheduleGuardrails(
        { scheduleKind: 'AI_SELF_TIMER', triggerMode: 'CRON_REPEAT', cronExpr: '*/15 * * * *' },
        0,
        'Asia/Shanghai',
      ),
    ).toThrow(ChronoGuardrailError);

    expect(() =>
      assertScheduleGuardrails(
        { scheduleKind: 'AI_SELF_TIMER', triggerMode: 'CRON_REPEAT', cronExpr: '*/30 * * * *' },
        0,
        'Asia/Shanghai',
      ),
    ).not.toThrow();

    expect(() =>
      assertScheduleGuardrails(
        { scheduleKind: 'AI_SELF_TIMER', triggerMode: 'DELAY_ONCE', delayMinutes: 4 },
        0,
        'Asia/Shanghai',
      ),
    ).toThrow(ChronoGuardrailError);

    expect(() =>
      assertScheduleGuardrails(
        { scheduleKind: 'AI_SELF_TIMER', triggerMode: 'DELAY_ONCE', delayMinutes: 5 },
        9,
        'Asia/Shanghai',
      ),
    ).not.toThrow();

    expect(() =>
      assertScheduleGuardrails(
        { scheduleKind: 'AI_SELF_TIMER', triggerMode: 'DELAY_ONCE', delayMinutes: 5 },
        10,
        'Asia/Shanghai',
      ),
    ).toThrow(ChronoGuardrailError);
  });

  it('doubles backoff factor every 3 consecutive noop runs (1 -> 2 -> 4) and resets on productive run', () => {
    let state = { consecutiveNoopRuns: 0, currentBackoffFactor: 1 };

    state = computeBackoffUpdate(state.consecutiveNoopRuns, state.currentBackoffFactor, false);
    expect(state).toEqual({ consecutiveNoopRuns: 1, currentBackoffFactor: 1 });

    state = computeBackoffUpdate(state.consecutiveNoopRuns, state.currentBackoffFactor, false);
    expect(state).toEqual({ consecutiveNoopRuns: 2, currentBackoffFactor: 1 });

    state = computeBackoffUpdate(state.consecutiveNoopRuns, state.currentBackoffFactor, false);
    expect(state).toEqual({ consecutiveNoopRuns: 3, currentBackoffFactor: 2 });

    state = computeBackoffUpdate(state.consecutiveNoopRuns, state.currentBackoffFactor, false);
    state = computeBackoffUpdate(state.consecutiveNoopRuns, state.currentBackoffFactor, false);
    state = computeBackoffUpdate(state.consecutiveNoopRuns, state.currentBackoffFactor, false);
    expect(state).toEqual({ consecutiveNoopRuns: 6, currentBackoffFactor: 4 });

    state = computeBackoffUpdate(state.consecutiveNoopRuns, state.currentBackoffFactor, true);
    expect(state).toEqual({ consecutiveNoopRuns: 0, currentBackoffFactor: 1 });
  });
});

describe('Strategy caps (war-room 3 rounds & tidal clones 10 cap)', () => {
  it('enforces war-room maxRounds = 3 cap', () => {
    expect(() => assertCanAppendWarRoomRound(0)).not.toThrow();
    expect(() => assertCanAppendWarRoomRound(2)).not.toThrow();
    expect(() => assertCanAppendWarRoomRound(3)).toThrow(WarRoomMaxRoundsError);
  });

  it('enforces tidal clone max = 10 cap', () => {
    expect(() => assertCloneCapacity(0, 10)).not.toThrow();
    expect(() => assertCloneCapacity(7, 3)).not.toThrow();
    expect(() => assertCloneCapacity(8, 3)).toThrow(TidalCloneLimitError);
    expect(() => assertCloneCapacity(10, 1)).toThrow(TidalCloneLimitError);
  });
});
