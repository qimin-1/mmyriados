import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readZoneToolsMap } from './zone-tools-map.js';

/**
 * The foundry writes `tools.map.json` and nothing else; the UI schema carries
 * widgets only. Before this reader existed every foundry-built zone handed its
 * worker an empty tool list, so the tools could be called by name but the model
 * never learned the names.
 */
let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'zone-tools-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes a fixture only inside the temp root; a stray path is a test bug. */
async function writeZone(zoneId: string, relPath: string, body: string): Promise<void> {
  const zoneRoot = path.resolve(root, 'zones', zoneId);
  const full = path.resolve(zoneRoot, relPath);
  if (full !== zoneRoot && !full.startsWith(zoneRoot + path.sep)) {
    throw new Error(`fixture path escapes the temp root: ${relPath}`);
  }
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, body, 'utf8');
}

describe('readZoneToolsMap', () => {
  it('reads the root tools.map.json a foundry zone writes', async () => {
    await writeZone(
      'zone-ext-a',
      'tools.map.json',
      JSON.stringify({
        tools: [
          {
            name: 'text_stats',
            description: '数一数字符',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
      }),
    );

    const result = await readZoneToolsMap(root, 'zone-ext-a');
    expect(result.error).toBeUndefined();
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]?.function.name).toBe('text_stats');
    expect(result.tools[0]?.function.parameters).toMatchObject({
      properties: { text: { type: 'string' } },
    });
  });

  it('falls back to the spec §6.1 adapters/ location', async () => {
    await writeZone(
      'zone-ext-b',
      'adapters/tools.map.json',
      JSON.stringify({ tools: [{ name: 'ping', description: '' }] }),
    );
    const result = await readZoneToolsMap(root, 'zone-ext-b');
    expect(result.tools.map((t) => t.function.name)).toEqual(['ping']);
  });

  it('prefers the root file when both exist', async () => {
    await writeZone('zone-ext-c', 'tools.map.json', JSON.stringify({ tools: [{ name: 'root' }] }));
    await writeZone(
      'zone-ext-c',
      'adapters/tools.map.json',
      JSON.stringify({ tools: [{ name: 'nested' }] }),
    );
    const result = await readZoneToolsMap(root, 'zone-ext-c');
    expect(result.tools.map((t) => t.function.name)).toEqual(['root']);
  });

  it('treats a missing file as no tools, not an error', async () => {
    const result = await readZoneToolsMap(root, 'zone-ext-nonexistent');
    expect(result.tools).toEqual([]);
    expect(result.error).toBeUndefined();
  });

  it('reports malformed JSON instead of silently dropping the zone tools', async () => {
    await writeZone('zone-ext-bad', 'tools.map.json', '{ "tools": [');
    const result = await readZoneToolsMap(root, 'zone-ext-bad');
    expect(result.error).toContain('not valid JSON');
  });

  it('gives every tool an empty object schema when inputSchema is absent', async () => {
    await writeZone('zone-ext-d', 'tools.map.json', JSON.stringify({ tools: [{ name: 'bare' }] }));
    const result = await readZoneToolsMap(root, 'zone-ext-d');
    expect(result.tools[0]?.function.parameters).toEqual({ type: 'object', properties: {} });
  });

  it('skips entries with no name rather than declaring an uncallable tool', async () => {
    await writeZone(
      'zone-ext-e',
      'tools.map.json',
      JSON.stringify({ tools: [{ description: 'no name' }, { name: 'ok' }] }),
    );
    const result = await readZoneToolsMap(root, 'zone-ext-e');
    expect(result.tools.map((t) => t.function.name)).toEqual(['ok']);
  });

  it.each(['..', '../etc', 'a/b', 'a\\b', ''])('refuses unsafe zone id %s', async (zoneId) => {
    const result = await readZoneToolsMap(root, zoneId);
    expect(result.tools).toEqual([]);
    expect(result.error).toContain('unsafe zone id');
  });
});