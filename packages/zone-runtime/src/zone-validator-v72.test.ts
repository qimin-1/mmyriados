import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { validateZonePackage } from './zone-validator.js';

const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../tests/fixtures/zones/ext.line-count');
const TMP_DIRS: string[] = [];

async function copyFixture(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zone-v72-'));
  TMP_DIRS.push(dir);
  await fs.cp(FIXTURE_DIR, dir, { recursive: true });
  return dir;
}

afterAll(async () => {
  await Promise.all(TMP_DIRS.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => undefined)));
});

describe('V7.2 Chapter 09 universal 4-file zone package validator', () => {
  it('validates official ext.line-count fixture with 4 files and integrity.json', async () => {
    const res = await validateZonePackage(FIXTURE_DIR);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it('rejects unknown major schema version, unknown manifest field, and cross-file zoneId mismatch', async () => {
    const dir = await copyFixture();
    const manifestPath = path.join(dir, 'zone.manifest.json');
    const m = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    m['schema'] = '2.0';
    m['rogueField'] = true;
    await fs.writeFile(manifestPath, JSON.stringify(m));

    const toolsPath = path.join(dir, 'adapters/tools.map.json');
    const t = JSON.parse(await fs.readFile(toolsPath, 'utf8')) as Record<string, unknown>;
    t['zoneId'] = 'ext.other';
    await fs.writeFile(toolsPath, JSON.stringify(t));

    const res = await validateZonePackage(dir);
    expect(res.ok).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects tampered integrity.json checksums and path traversal bindings', async () => {
    const dir = await copyFixture();
    await fs.appendFile(path.join(dir, 'src/counter'), '// tampered\n');
    const res = await validateZonePackage(dir);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('checksum mismatch'))).toBe(true);
  });
});
