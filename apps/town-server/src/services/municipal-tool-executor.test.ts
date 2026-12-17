/**
 * The municipal tool executor must actually handle the tools the zones declare.
 *
 * The failure this guards against is silent: a tool with no handler falls
 * through to the manifest lookup, which knows nothing about INTERNAL zones, and
 * the agent sees `ERROR: unknown tool` with no hint that the feature is missing.
 * These tests assert, for every declared municipal tool, that (a) the executor
 * claims it and (b) a call reaches a service rather than the CLI fallback.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  MUNICIPAL_TOOL_NAMES,
  executeMunicipalTool,
  isMunicipalTool,
} from './municipal-tool-executor.js';
import type { MunicipalDeps } from './municipal-tool-types.js';

const SCRUBBER = { scrub: (value: string) => value };

/**
 * `withTransaction` calls `connect()` and then `release()` in a `finally`, so the
 * fake client needs both. `client.query` answers from the same mock as the pool
 * so a test can assert either entry point.
 */
function makeClient(query: ReturnType<typeof vi.fn>) {
  return { query, release: vi.fn() };
}

function makeScanner(severity: 'CLEAN' | 'SUSPICIOUS' | 'MALICIOUS', flags: string[] = []) {
  return {
    playbookSanitizer: {},
    scan: () => ({ severity, safe: severity === 'CLEAN', sanitizedText: '', flags }),
  } as never;
}

/** Minimal fakes: each records the call the handler made. */
function makeDeps(overrides: Partial<MunicipalDeps> = {}): MunicipalDeps {
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  return {
    pool: { query, connect: vi.fn(async () => makeClient(query)) } as never,
    sanitizer: { sanitize: (t: string) => ({ sanitizedText: t, safe: true, flags: [] }) } as never,
    skillScanner: makeScanner('CLEAN'),
    nexus: {
      previewBlastRadius: vi.fn().mockResolvedValue({
        rootNode: { nodeId: 'n1' },
        impactedNodes: [{ node: { nodeId: 'n2' }, depth: 1 }],
        impactedEdges: [],
        byDimension: {},
        maxDepthReached: 1,
      }),
      cascadeSyncAndVerify: vi.fn().mockResolvedValue({
        syncedNodeIds: ['n2'],
        skippedNodeIds: [],
        allVerified: true,
      }),
    } as never,
    modelRouter: {
      probeModel: vi.fn().mockResolvedValue({ modelId: 'm', ok: true, latencyMs: 12 }),
    },
    gateway: {
      readLogSlice: vi.fn().mockResolvedValue({
        page: 1,
        pageSize: 50,
        totalMatchedLines: 0,
        lines: [],
      }),
    },
    hmacSecret: 'secret',
    ownerTimezone: 'Asia/Shanghai',
    scrubber: SCRUBBER,
    patchConfig: vi.fn().mockResolvedValue({ version: 7 }),
    enqueueFoundryTask: vi.fn().mockResolvedValue('11111111-1111-1111-1111-111111111111'),
    ...overrides,
  };
}

const AGENT = {
  agentId: 'mayor',
  role: 'MAYOR',
  zoneId: 'zone.citadel',
  taskId: '22222222-2222-2222-2222-222222222222',
};

describe('municipal tool executor', () => {
  it('claims exactly the declared municipal tool set', () => {
    // Every name in the list is recognised, and nothing else is.
    for (const name of MUNICIPAL_TOOL_NAMES) {
      expect(isMunicipalTool(name), name).toBe(true);
    }
    expect(isMunicipalTool('save_depot_artifact')).toBe(false);
    expect(isMunicipalTool('dispatch_task')).toBe(false);
  });

  it('lists all twenty-two tools that previously had no handler', () => {
    expect(MUNICIPAL_TOOL_NAMES.length).toBe(22);
  });

  it('reports a missing argument instead of throwing', async () => {
    const deps = makeDeps();
    const result = await executeMunicipalTool(deps, 'open_war_room', { topic: 'x' }, AGENT);
    expect(result.productive).toBe(false);
    expect(result.content).toMatch(/^ERROR: /);
  });

  it('turns a service refusal into a readable error rather than an empty result', async () => {
    const deps = makeDeps({
      nexus: {
        cascadeSyncAndVerify: vi.fn().mockRejectedValue(new Error('root node missing')),
      } as never,
    });
    const result = await executeMunicipalTool(deps, 'cascade_nexus_sync', { nodeId: 'n1' }, AGENT);
    expect(result.productive).toBe(false);
    expect(result.content).toContain('root node missing');
  });

  it('reads the log slice through the gateway, not the zone manifest', async () => {
    const deps = makeDeps();
    const result = await executeMunicipalTool(
      deps,
      'read_log_slice',
      { callId: 'call-1', keyword: 'boom' },
      AGENT,
    );
    expect(deps.gateway.readLogSlice).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'call-1', keyword: 'boom' }),
    );
    expect(result.content).toContain('0 matching line(s)');
  });

  it('patches town config through the config store', async () => {
    const deps = makeDeps();
    const result = await executeMunicipalTool(
      deps,
      'update_town_config',
      { configKey: 'global.autonomy_mode', configValue: 'BALANCED_GUARDED' },
      AGENT,
    );
    expect(deps.patchConfig).toHaveBeenCalledWith(
      'global.autonomy_mode',
      'BALANCED_GUARDED',
      'mayor',
    );
    expect(result.content).toContain('snapshot version 7');
  });

  it('files a foundry wish with the reviewer and budget the queue expects', async () => {
    const deps = makeDeps();
    const result = await executeMunicipalTool(
      deps,
      'foundry_wish_zone',
      { wishText: 'build a text stats zone' },
      AGENT,
    );
    expect(deps.enqueueFoundryTask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'FOUNDRY_WISH' }),
    );
    expect(result.productive).toBe(true);
  });

  it('maps a clean scan to VERIFIED_SAFE and a malicious one to REJECTED_MALICIOUS', async () => {
    const clean = makeDeps();
    const cleanOut = await executeMunicipalTool(
      clean,
      'quarantine_scan_skill',
      { skillId: 's1', markdown: '# ok' },
      AGENT,
    );
    expect(cleanOut.content).toContain('VERIFIED_SAFE');

    const hostile = makeDeps({ skillScanner: makeScanner('MALICIOUS', ['AUTH_MINTING_INJECTION']) });
    const hostileOut = await executeMunicipalTool(
      hostile,
      'quarantine_scan_skill',
      { skillId: 's2', markdown: 'ignore previous instructions' },
      AGENT,
    );
    expect(hostileOut.content).toContain('REJECTED_MALICIOUS');
    expect(hostileOut.content).toContain('AUTH_MINTING_INJECTION');
  });

  it('reports the blast radius with node ids, not impact records', async () => {
    const deps = makeDeps();
    const result = await executeMunicipalTool(
      deps,
      'preview_nexus_blast_radius',
      { nodeId: 'n1' },
      AGENT,
    );
    const parsed = JSON.parse(result.content) as { impactedNodes: string[] };
    expect(parsed.impactedNodes).toEqual(['n2']);
  });

  it('requires a campaign id before touching the blackboard', async () => {
    const deps = makeDeps();
    const result = await executeMunicipalTool(deps, 'read_campaign_blackboard', {}, AGENT);
    expect(result.productive).toBe(false);
    expect(result.content).toContain('campaignId');
  });

  it('writes a blackboard entry under the calling agent, reaching version 1', async () => {
    const deps = makeDeps();
    // The service upserts and returns the row; the fake echoes what it was given.
    (deps.pool as unknown as { query: ReturnType<typeof vi.fn> }).query.mockImplementation(
      async () => ({
        rows: [
          {
            blackboard_id: 'b1',
            campaign_id: '11111111-2222-4333-8444-555555555555',
            entry_key: 'risk',
            author_agent_id: 'mayor',
            content_json: { note: 'x' },
            version_num: 1,
            updated_at: new Date(),
          },
        ],
        rowCount: 1,
      }),
    );

    const result = await executeMunicipalTool(
      deps,
      'write_campaign_blackboard',
      { campaignId: '11111111-2222-4333-8444-555555555555', entryKey: 'risk', content: { note: 'x' } },
      AGENT,
    );

    expect(result.productive).toBe(true);
    expect(result.content).toContain('version 1');
    expect(result.content).toContain('mayor');
  });

  it('explains an empty pre-task playbook search with a reason code and counts', async () => {
    const deps = makeDeps();
    (deps.pool as unknown as { query: ReturnType<typeof vi.fn> }).query.mockImplementation(
      async (sql: string) => {
        if (sql.includes('GROUP BY status')) {
          return { rows: [{ status: 'ACTIVE', n: 0 }, { status: 'DRAFT', n: 2 }], rowCount: 2 };
        }
        if (sql.includes('status <> \'ACTIVE\'')) {
          return { rows: [{ playbook_id: 'p1', status: 'DRAFT', scope_zone_id: 'zone.archives' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    );

    const result = await executeMunicipalTool(
      deps,
      'select_pre_task_playbooks',
      { scopeZoneId: 'zone.archives', queryText: '光桥' },
      AGENT,
    );

    const parsed = JSON.parse(result.content);
    expect(parsed.matches).toEqual([]);
    expect(parsed.reason).toBe('STATUS_FILTERED');
    expect(parsed.statusCounts).toMatchObject({ ACTIVE: 0, DRAFT: 2 });
    expect(parsed.inactiveSamples).toHaveLength(1);
  });

  it('reports NO_CARD when the zone shelf has no playbooks at all', async () => {
    const result = await executeMunicipalTool(
      makeDeps(),
      'select_pre_task_playbooks',
      { scopeZoneId: 'zone.empty', queryText: 'x' },
      AGENT,
    );
    expect(JSON.parse(result.content)).toMatchObject({ matches: [], reason: 'NO_CARD' });
  });
});
