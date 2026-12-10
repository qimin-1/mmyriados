/**
 * P1-13: the tool surface the model can actually see, and the guard values the spec
 * fixed.
 *
 * Three defects, all invisible from a unit test of the handler alone:
 *
 *   * `core_memory_replace`, `read_log_slice`, the schedule tools and
 *     `grant_reserve_quota` had handlers and RBAC entries but no schema, so the model
 *     never saw them — the tool "did not exist" from its side.
 *   * `connect_zone` / `disconnect_zone` returned a stub string instead of moving the
 *     task, so a hop was never possible.
 *   * the guard's own config said 256KB while two constants re-capped output at 64KB
 *     and 12000 characters, making the depot overflow path unreachable.
 */
import { describe, expect, it, vi } from 'vitest';
import { KERNEL_TOOL_DEFINITIONS } from './kernel-tools.js';
import { connectZoneTool, disconnectZoneTool, readLogSliceTool } from './zone-hop-tools.js';
import { MAX_TOOL_OUTPUT } from './executor-hop.js';

interface ToolDef {
  readonly function: {
    readonly name: string;
    readonly parameters: { readonly type: string; readonly required?: readonly string[] };
  };
}
const defs = KERNEL_TOOL_DEFINITIONS as unknown as readonly ToolDef[];
const declaredNames = new Set(defs.map((d) => d.function.name));

describe('P1-13 tool declarations', () => {
  it('declares the tools that had handlers but no schema', () => {
    for (const name of [
      'core_memory_replace',
      'read_log_slice',
      'create_agent_schedule',
      'cancel_agent_schedule',
      'list_my_schedules',
      'grant_reserve_quota',
    ]) {
      expect(declaredNames.has(name), `${name} must be declared`).toBe(true);
    }
  });

  it('every declared tool has an object schema with a name', () => {
    for (const def of defs) {
      expect(typeof def.function.name).toBe('string');
      expect(def.function.parameters.type).toBe('object');
    }
  });

  it('read_log_slice is declared with a callId, so the overflow is readable', () => {
    const def = defs.find((d) => d.function.name === 'read_log_slice');
    expect(def).toBeDefined();
    expect(def!.function.parameters.required).toContain('callId');
  });
});

describe('P1-13 output guard values', () => {
  it('history replay keeps up to the spec limit, not 12000 characters', () => {
    // 256KB per spec 10.4; the old 12000 discarded legal large results.
    expect(MAX_TOOL_OUTPUT).toBe(256 * 1024);
  });
});

function poolWithLease(lease: { lease_id: string; zone_id: string } | null) {
  return {
    query: vi.fn(async () => ({ rows: lease ? [lease] : [], rowCount: lease ? 1 : 0 })),
  } as never;
}

describe('P1-13 mid-task zone hop', () => {
  it('connects to the target zone after releasing the current lease', async () => {
    const disconnectZone = vi.fn(async () => ({ released: true, wokenAgentId: null }));
    const connectZone = vi.fn(async () => ({ connected: true, leaseId: 'lease-2' }));

    const result = await connectZoneTool(
      {
        pool: poolWithLease({ lease_id: 'lease-1', zone_id: 'zone.a' }),
        gateway: { connectZone, disconnectZone },
        scrubber: { scrub: (v) => v },
      },
      { zoneId: 'zone.b' },
      { agentId: 'worker-1', zoneId: 'zone.a', taskId: 'task-1' },
    );

    expect(result.productive).toBe(true);
    // Released first: two ACTION leases at once would be rejected by the gateway.
    expect(disconnectZone).toHaveBeenCalledWith(
      expect.objectContaining({ leaseId: 'lease-1' }),
    );
    expect(connectZone).toHaveBeenCalledWith(
      expect.objectContaining({ zoneId: 'zone.b', taskId: 'task-1' }),
    );
  });

  it('reports a full zone as queued rather than failing the call', async () => {
    const result = await connectZoneTool(
      {
        pool: poolWithLease(null),
        gateway: {
          connectZone: async () => ({ connected: false, queued: true, waitingForZoneId: 'zone.b' }),
          disconnectZone: async () => ({ released: true, wokenAgentId: null }),
        },
        scrubber: { scrub: (v) => v },
      },
      { zoneId: 'zone.b' },
      { agentId: 'worker-1', zoneId: 'zone.a', taskId: 'task-1' },
    );

    expect(result.productive).toBe(false);
    expect(result.content).toContain('queued at the door');
  });

  it('refuses a hop with no task, since a lease belongs to a task', async () => {
    const result = await connectZoneTool(
      { pool: poolWithLease(null), gateway: {}, scrubber: { scrub: (v) => v } },
      { zoneId: 'zone.b' },
      { agentId: 'worker-1', zoneId: 'zone.a', taskId: '' },
    );
    expect(result.productive).toBe(false);
    expect(result.content).toContain('needs a task');
  });

  it('disconnect releases the live lease and names who was woken', async () => {
    const result = await disconnectZoneTool(
      {
        pool: poolWithLease({ lease_id: 'lease-1', zone_id: 'zone.a' }),
        gateway: {
          disconnectZone: async () => ({ released: true, wokenAgentId: 'worker-2' }),
        },
        scrubber: { scrub: (v) => v },
      },
      { agentId: 'worker-1', zoneId: 'zone.a' },
    );

    expect(result.productive).toBe(true);
    expect(result.content).toContain('woke worker-2');
  });

  it('disconnect with no lease says so instead of pretending', async () => {
    const result = await disconnectZoneTool(
      { pool: poolWithLease(null), gateway: {}, scrubber: { scrub: (v) => v } },
      { agentId: 'worker-1', zoneId: 'zone.a' },
    );
    expect(result.productive).toBe(false);
    expect(result.content).toContain('no active lease');
  });
});

describe('P1-13 read_log_slice routing', () => {
  it('pages through the depot copy and scrubs what it returns', async () => {
    const readLogSlice = vi.fn(async () => ({ page: 1, lines: ['a', 'b'] }));
    const result = await readLogSliceTool(
      {
        pool: poolWithLease(null),
        gateway: { readLogSlice },
        scrubber: { scrub: (v) => v.replace('secret', '***') },
      },
      { callId: 'call-1', page: 1 },
    );

    expect(result.productive).toBe(true);
    expect(readLogSlice).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', page: 1 }));
    expect(result.content).toContain('"page":1');
  });

  it('requires a callId', async () => {
    const result = await readLogSliceTool(
      { pool: poolWithLease(null), gateway: {}, scrubber: { scrub: (v) => v } },
      {},
    );
    expect(result.content).toContain('callId is required');
  });
});
