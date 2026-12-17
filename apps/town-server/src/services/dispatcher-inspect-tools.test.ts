import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectProbeTool } from './dispatcher-inspect-tools.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe('inspectProbeTool cross-zone evidence', () => {
  it('reads a colleague task workspace under the task target zone, not the asker zone', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inspect-'));
    dirs.push(root);
    const taskId = '11111111-1111-4111-8111-111111111111';
    const targetDir = path.join(root, 'zone.other', 'tasks', taskId);
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'stdout.log'), 'worker evidence line');

    const pool = {
      query: async (sql: string) => {
        if (sql.includes('target_zone_id FROM tasks')) return { rows: [{ target_zone_id: 'zone.other' }] };
        return { rows: [] };
      },
    } as never;

    const result = await inspectProbeTool(
      { pool, workspaceRoot: root, scrubber: { scrub: (v) => v } },
      'inspect_terminal_tail',
      { taskId },
      { zoneId: 'zone.citadel', taskId: '' },
    );

    expect(result.content).toContain('worker evidence line');
  });

  it('reports a patrol with no task without touching the database', async () => {
    let touched = false;
    const pool = { query: async () => { touched = true; return { rows: [] }; } } as never;
    const result = await inspectProbeTool(
      { pool, workspaceRoot: '/tmp', scrubber: { scrub: (v) => v } },
      'inspect_state_probe',
      {},
      { zoneId: 'zone.citadel', taskId: '' },
    );
    expect(result.content).toContain('no task in flight');
    expect(touched).toBe(false);
  });
});
