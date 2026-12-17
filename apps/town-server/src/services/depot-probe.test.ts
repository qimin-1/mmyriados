import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectDepotArtifact, parseImageMeta } from './depot-probe.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('parseImageMeta', () => {
  it('reads PNG dimensions and detects trailing bytes after IEND', () => {
    const clean = parseImageMeta(PNG_1X1);
    expect(clean).toMatchObject({ format: 'PNG', width: 1, height: 1, iendFound: true, trailingBytes: 0 });
    const dirty = Buffer.concat([PNG_1X1, Buffer.from('extra-bytes')]);
    expect(parseImageMeta(dirty)).toMatchObject({ trailingBytes: 11, iendFound: true });
  });
});

describe('inspectDepotArtifact', () => {
  it('reports size, hashes, magic bytes, image dimensions, duplicates and links', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'depot-probe-'));
    tempDirs.push(dataDir);
    const hash = createHash('sha256').update(PNG_1X1).digest('hex');
    const uri = `depot://sha256:${hash}/shot.png`;
    const rel = `${hash}/shot.png`;
    await fs.mkdir(path.join(dataDir, 'depot', hash), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'depot', rel), PNG_1X1);

    const pool = {
      query: async (sql: string, values: unknown[] = []) => {
        if (sql.includes('FROM depot_artifacts WHERE artifact_uri = $1')) {
          if (values[0] !== uri) return { rows: [] };
          return {
            rows: [
              {
                artifact_uri: uri,
                sha256_hash: hash,
                producer_zone_id: 'zone.chat',
                producer_task_id: null,
                file_name: 'shot.png',
                mime_type: 'image/png',
                byte_size: PNG_1X1.length,
                storage_rel_path: rel,
                is_pinned: false,
                status: 'ACTIVE',
              },
            ],
          };
        }
        if (sql.includes('COUNT(*)::int AS n FROM depot_artifacts')) return { rows: [{ n: 2 }] };
        if (sql.includes('FROM artifact_links WHERE artifact_uri = $1')) {
          return { rows: [{ link_id: 'l1', file_name: 'shot.png', owner_ref: 'OWNER', pinned: false }] };
        }
        return { rows: [] };
      },
    } as never;

    const probe = await inspectDepotArtifact(pool, dataDir, uri);
    expect(probe.found).toBe(true);
    expect(probe.hashMatches).toBe(true);
    expect(probe.actualHash).toBe(hash);
    expect(probe.actualBytes).toBe(PNG_1X1.length);
    expect(probe.prefixHex).toBe('89504e470d0a1a0a');
    expect(probe.image).toMatchObject({ format: 'PNG', width: 1, height: 1 });
    expect(probe.duplicateCount).toBe(2);
    expect(probe.links).toHaveLength(1);
  });

  it('refuses unknown hashes and unrecognized references', async () => {
    const pool = {
      query: async () => ({ rows: [] }),
    } as never;
    const missing = await inspectDepotArtifact(pool, '/tmp/none', 'b'.repeat(64));
    expect(missing.found).toBe(false);
    expect(missing.reason).toContain('no depot artifact');

    const bad = await inspectDepotArtifact(pool, '/tmp/none', 'not-a-ref');
    expect(bad.found).toBe(false);
    expect(bad.reason).toContain('expected a depot');
  });
});
