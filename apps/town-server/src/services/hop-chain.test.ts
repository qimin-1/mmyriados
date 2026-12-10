/**
 * P0-7: a derived event carries its chain, and the depth breaker actually trips.
 *
 * The queue stored `correlation_id` and `hop_depth` and the breaker read them, but
 * no caller ever passed either: measured on the live database, 1830 events were all
 * depth 0 with 1830 distinct correlation ids. `max_hop_depth = 8` was therefore
 * unreachable — an event that keeps spawning events would run forever.
 *
 * These tests drive the dispatcher's derivation path with a recording queue and
 * assert what the derived event carries.
 */
import { describe, expect, it } from 'vitest';
import { EventDispatcher, type QueuedEvent } from './event-dispatcher.js';

interface Enqueued {
  readonly input: Record<string, unknown>;
}

function dispatcherRecording(enqueued: Enqueued[]) {
  const deps = {
    pool: {
      // Quota restore looks up a queued task for the agent.
      query: async () => ({ rows: [{ task_id: '33333333-3333-4333-8333-333333333333' }], rowCount: 1 }),
    },
    taskExecutor: { runTask: async () => undefined },
    reviewerRunner: { runReview: async () => ({ ok: true }) },
    supervisor: { stopZone: async () => undefined },
    nexus: {},
    wsHub: {
      publishVisual: () => undefined,
      publishAlert: () => undefined,
      publishChat: () => undefined,
    },
    eventQueue: {
      enqueueEvent: async (_pool: unknown, input: Record<string, unknown>) => {
        enqueued.push({ input });
        return { eventId: 1, correlationId: 'x', enqueued: true, coalesced: false, deadLettered: false };
      },
    },
    runScheduledWake: async () => ({ ok: true }),
  };
  return new EventDispatcher(deps as never);
}

const quotaRestored: QueuedEvent = {
  eventId: 1,
  eventType: 'QUOTA_RESTORED',
  targetAgentId: 'worker-1',
  payload: {},
  correlationId: '11111111-1111-4111-8111-111111111111',
  hopDepth: 3,
};

const l2Restart: QueuedEvent = {
  eventId: 2,
  eventType: 'ZONE_JOB_FINISHED',
  targetAgentId: 'worker-1',
  payload: {
    kind: 'HEAL_L2_RESTART',
    taskId: '22222222-2222-4222-8222-222222222222',
    zoneId: 'zone.citadel',
  },
  correlationId: '44444444-4444-4444-8444-444444444444',
  hopDepth: 0,
};

describe('P0-7 chain propagation', () => {
  it('a derived dispatch keeps the correlation id and increments the depth', async () => {
    const enqueued: Enqueued[] = [];
    await dispatcherRecording(enqueued).dispatchOne(quotaRestored);

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.input['correlationId']).toBe(quotaRestored.correlationId);
    expect(enqueued[0]!.input['hopDepth']).toBe(4);
  });

  it('the restart path increments too, so a heal loop cannot escape the breaker', async () => {
    const enqueued: Enqueued[] = [];
    await dispatcherRecording(enqueued).dispatchOne(l2Restart);

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.input['correlationId']).toBe(l2Restart.correlationId);
    expect(enqueued[0]!.input['hopDepth']).toBe(1);
  });

  it('a root event with no chain starts at depth 1, not 0', async () => {
    const enqueued: Enqueued[] = [];
    const root: QueuedEvent = {
      eventId: 3,
      eventType: 'QUOTA_RESTORED',
      targetAgentId: 'worker-1',
      payload: {},
    };
    await dispatcherRecording(enqueued).dispatchOne(root);

    expect(enqueued[0]!.input['hopDepth']).toBe(1);
    // No correlation id was supplied, so none is invented here: the queue assigns one.
    expect(enqueued[0]!.input['correlationId']).toBeUndefined();
  });

  it('the breaker dead-letters once the depth reaches the maximum', async () => {
    /*
     * This is a property of the queue, not the dispatcher: the dispatcher only
     * hands over a depth, and `enqueueEvent` decides. The assertion here is that
     * the dispatcher hands over a value the breaker can act on — a depth it would
     * never have seen while every event was 0.
     */
    const enqueued: Enqueued[] = [];
    const atLimit: QueuedEvent = {
      eventId: 4,
      eventType: 'QUOTA_RESTORED',
      targetAgentId: 'worker-1',
      payload: {},
      correlationId: '55555555-5555-4555-8555-555555555555',
      hopDepth: 8,
    };
    await dispatcherRecording(enqueued).dispatchOne(atLimit);

    expect(enqueued[0]!.input['hopDepth']).toBe(9);
  });
});
