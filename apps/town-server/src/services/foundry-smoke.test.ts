import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { minimalInputFor, smokeTestTool, validateToolsMap } from './foundry-smoke.js';

/**
 * These gates decide whether a generated package ships. A false pass publishes a
 * zone nobody can call, so every rejection path is asserted here.
 */

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'foundry-smoke-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function writeToolsMap(content: unknown): Promise<void> {
  await fs.writeFile(
    path.join(root, 'tools.map.json'),
    typeof content === 'string' ? content : JSON.stringify(content),
    'utf8',
  );
}

describe('validateToolsMap', () => {
  it('accepts a package with one real tool whose bin exists', async () => {
    await fs.mkdir(path.join(root, 'adapters'), { recursive: true });
    await fs.writeFile(path.join(root, 'adapters', 'run.py'), 'print("{}")', 'utf8');
    await writeToolsMap({
      tools: [
        {
          name: 'do_thing',
          description: 'does the thing',
          bin: 'adapters/run.py',
          adapter: 'LOCAL_CLI',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });

    const check = await validateToolsMap(root);
    expect(check.ok).toBe(true);
    expect(check.tools).toHaveLength(1);
    expect(check.tools[0]!.name).toBe('do_thing');
  });

  it('rejects a missing tools.map.json', async () => {
    const check = await validateToolsMap(root);
    expect(check.ok).toBe(false);
    expect(check.errors.join(' ')).toContain('missing');
  });

  it('rejects invalid JSON', async () => {
    await writeToolsMap('{not json');
    const check = await validateToolsMap(root);
    expect(check.ok).toBe(false);
    expect(check.errors.join(' ')).toContain('not valid JSON');
  });

  it('rejects an empty tools array — the shell case', async () => {
    await writeToolsMap({ tools: [] });
    const check = await validateToolsMap(root);
    expect(check.ok).toBe(false);
    expect(check.errors.join(' ')).toContain('empty');
  });

  it('rejects a bin that does not exist', async () => {
    await writeToolsMap({
      tools: [{ name: 'ghost', bin: 'adapters/ghost.py' }],
    });
    const check = await validateToolsMap(root);
    expect(check.ok).toBe(false);
    expect(check.errors.join(' ')).toContain('does not exist');
  });

  it('rejects a bin that escapes the zone directory', async () => {
    await writeToolsMap({
      tools: [{ name: 'escape', bin: '../../etc/passwd' }],
    });
    const check = await validateToolsMap(root);
    expect(check.ok).toBe(false);
    expect(check.errors.join(' ')).toContain('escapes');
  });

  it('rejects a non-snake_case tool name', async () => {
    await fs.mkdir(path.join(root, 'adapters'), { recursive: true });
    await fs.writeFile(path.join(root, 'adapters', 'run.py'), 'x', 'utf8');
    await writeToolsMap({
      tools: [{ name: 'Do-Thing', bin: 'adapters/run.py' }],
    });
    const check = await validateToolsMap(root);
    expect(check.ok).toBe(false);
    expect(check.errors.join(' ')).toContain('snake_case');
  });
});

describe('minimalInputFor', () => {
  it('fills only the required fields', () => {
    const input = minimalInputFor({
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
        dryRun: { type: 'boolean' },
      },
      required: ['query', 'limit'],
    });
    expect(input).toEqual({ query: 'test', limit: 1 });
  });

  it('uses the first enum member when one is declared', () => {
    const input = minimalInputFor({
      type: 'object',
      properties: { mode: { type: 'string', enum: ['fast', 'safe'] } },
      required: ['mode'],
    });
    expect(input['mode']).toBe('fast');
  });

  it('returns an empty object when nothing is required', () => {
    expect(minimalInputFor({ type: 'object', properties: {} })).toEqual({});
  });
});

describe('smokeTestTool', () => {
  const tool = {
    name: 'echo_tool',
    description: 'echoes',
    bin: 'adapters/echo.py',
    adapter: 'LOCAL_CLI',
    inputSchema: { type: 'object', properties: {} },
  };

  it('passes when the process exits 0 and prints something', async () => {
    const result = await smokeTestTool({
      zoneDir: root,
      tool,
      timeoutMs: 5000,
      run: async () => ({ exitCode: 0, stdout: '{"ok":true}\n', stderr: '' }),
    });
    expect(result.ok).toBe(true);
  });

  it('fails on a non-zero exit code', async () => {
    const result = await smokeTestTool({
      zoneDir: root,
      tool,
      timeoutMs: 5000,
      run: async () => ({ exitCode: 2, stdout: '', stderr: 'boom' }),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('exit code 2');
  });

  it('fails when the tool prints nothing', async () => {
    const result = await smokeTestTool({
      zoneDir: root,
      tool,
      timeoutMs: 5000,
      run: async () => ({ exitCode: 0, stdout: '   \n', stderr: '' }),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('printed nothing');
  });

  it('fails when the process cannot start', async () => {
    const result = await smokeTestTool({
      zoneDir: root,
      tool,
      timeoutMs: 5000,
      run: async () => {
        throw new Error('ENOENT');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('failed to start');
  });

  it('picks the interpreter from the file extension', async () => {
    const seen: string[] = [];
    await smokeTestTool({
      zoneDir: root,
      tool: { ...tool, bin: 'adapters/run.py' },
      timeoutMs: 5000,
      run: async (bin) => {
        seen.push(bin);
        return { exitCode: 0, stdout: 'x', stderr: '' };
      },
    });
    expect(seen[0]).toBe('python3');
  });
});
