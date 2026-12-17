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

  it('read_log_slice is declared for both callId and Depot artifact references', () => {
    const def = defs.find((d) => d.function.name === 'read_log_slice');
    expect(def).toBeDefined();
    const params = def!.function.parameters as unknown as {
      properties?: Record<string, unknown>;
    };
    expect(params.properties?.['callId']).toBeDefined();
    expect(params.properties?.['artifactUri']).toBeDefined();
    expect(params.properties?.['sha256']).toBeDefined();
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

describe('V7.2 Ch. 17.3 meta-tools', () => {
  it('declares all 19 V7.2 kernel meta-tools', () => {
    for (const name of [
      'update_agent_schedule', 'request_reserve_quota', 'open_war_room', 'spawn_tidal_clones',
      'update_strategic_horizon', 'request_capability', 'list_capability_waiters', 'update_town_config',
      'report_sensor_event', 'submit_playbook', 'propose_skill', 'preview_dependency_change',
      'request_maintenance', 'propose_adapter', 'build_trial', 'run_acceptance',
      'get_goal_readiness', 'get_handover_status', 'request_wait_recheck',
    ]) {
      expect(declaredNames.has(name), `${name} must be declared`).toBe(true);
    }
  });
});
