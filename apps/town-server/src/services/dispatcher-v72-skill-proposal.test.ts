import { describe, expect, it } from 'vitest';
import { executeV72KernelTool } from './dispatcher-v72-tools.js';

const agent = { agentId: 'skill-hunter', role: 'SKILL_HUNTER' as never, zoneId: 'zone.skill_hub' };

describe('propose_skill receipt', () => {
  it('returns duplicate=true with the existing revision instead of inserting again', async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('ORDER BY revision DESC LIMIT 1')) {
          return {
            rows: [{ skill_version_id: 'v1', revision: 1, state: 'STAGED', digest: 'same-digest' }],
          };
        }
        if (sql.includes('FROM skills_arsenal')) {
          return { rows: [{ display_name: 'Demo', security_scan_state: 'VERIFIED_SAFE' }] };
        }
        return { rows: [] };
      },
    } as never;

    const result = await executeV72KernelTool(
      pool,
      { scrub: (v) => v },
      'propose_skill',
      { sourceRef: 'https://example.com/demo', digest: 'same-digest' },
      agent,
    );

    const parsed = JSON.parse(result.content).data;
    expect(parsed.duplicate).toBe(true);
    expect(parsed.revision).toBe(1);
    expect(parsed.existingInLibrary).toMatchObject({ displayName: 'Demo' });
    expect(queries.some((sql) => sql.includes('INSERT INTO skill_versions'))).toBe(false);
  });

  it('records the proposer in checks when storing a new revision', async () => {
    const inserts: Array<{ sql: string; params?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('ORDER BY revision DESC LIMIT 1')) return { rows: [] };
        if (sql.includes('FROM skills_arsenal')) return { rows: [] };
        if (sql.includes('MAX(revision)')) return { rows: [{ next_rev: 1 }] };
        if (sql.includes('INSERT INTO skill_versions')) {
          inserts.push({ sql, ...(params ? { params } : {}) });
          return { rows: [{ skill_version_id: 'new-v1' }] };
        }
        return { rows: [] };
      },
    } as never;

    const result = await executeV72KernelTool(
      pool,
      { scrub: (v) => v },
      'propose_skill',
      { sourceRef: 'https://example.com/new', digest: 'fresh-digest', checks: { license: 'MIT' } },
      agent,
    );

    const parsed = JSON.parse(result.content).data;
    expect(parsed.duplicate).toBe(false);
    expect(inserts).toHaveLength(1);
    const checks = JSON.parse(String(inserts[0]!.params?.[4]));
    expect(checks).toMatchObject({ license: 'MIT', proposedBy: 'skill-hunter' });
  });
});
