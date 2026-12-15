/**
 * Architecture rails for the spec's anti-shortcut red lines (spec §13.3).
 *
 * These are the rails that can be checked mechanically. Each one exists because
 * the failure it prevents is invisible in review: a convenience dependency, a
 * second WebGL context, or `pi` leaking out of the adapter and into business
 * code would all work perfectly today and only hurt later.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Directories that are not source: build output, deps, and tool state. */
function isSkipped(name: string): boolean {
  return (
    name === 'node_modules' ||
    name === 'dist' ||
    name === 'build' ||
    name === '.git' ||
    name === '.gradle' ||
    name.startsWith('.')
  );
}

function walk(dir: string, extensions: readonly string[]): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (isSkipped(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/** Red line 2: the core base depends on Node + PostgreSQL only. */
describe('red line 2: no mandatory Docker, NATS, Neo4j or local SQLite', () => {
  it('none of those drivers appear in any workspace manifest', () => {
    const forbidden = ['dockerode', 'nats', 'neo4j-driver', 'better-sqlite3', 'sqlite3', 'kafkajs'];
    const manifests = walk(REPO_ROOT, ['package.json']).filter(
      (file) => !file.includes(`${path.sep}data${path.sep}`),
    );
    expect(manifests.length).toBeGreaterThan(0);

    const offenders: Array<{ file: string; dependency: string }> = [];
    for (const file of manifests) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const deps = (parsed[section] ?? {}) as Record<string, string>;
        for (const name of Object.keys(deps)) {
          if (forbidden.includes(name)) {
            offenders.push({ file: path.relative(REPO_ROOT, file), dependency: name });
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

/** Red line 3: `pi` stays behind the adapter, and the port exists for swapping it. */
describe('red line 3: pi is behind CodingDriverPort, never in business code', () => {
  it('declares the CodingDriverPort interface', () => {
    const schemas = fs.readFileSync(
      path.join(REPO_ROOT, 'packages', 'shared-types', 'src', 'schemas.ts'),
      'utf8',
    );
    expect(schemas).toContain('interface CodingDriverPort');
  });

  it('only the zone runtime and the foundry author mention pi-coding-agent', () => {
    const files = walk(path.join(REPO_ROOT, 'packages'), ['.ts']).concat(
      walk(path.join(REPO_ROOT, 'apps', 'town-server', 'src'), ['.ts']),
    );
    const offenders = files
      .filter((file) => !file.endsWith('.test.ts'))
      .filter((file) => fs.readFileSync(file, 'utf8').includes('pi-coding-agent'))
      .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join('/'))
      .filter(
        (rel) =>
          !rel.startsWith('packages/zone-runtime/') &&
          rel !== 'apps/town-server/src/services/foundry-author.ts' &&
          rel !== 'apps/town-server/src/index.ts',
      );
    expect(offenders).toEqual([]);
  });
});

/** Red line 17: one WebGL context in the whole web app. */
describe('red line 17: a single <Canvas> in the web app', () => {
  it('mounts exactly one react-three-fiber Canvas', () => {
    const files = walk(path.join(REPO_ROOT, 'apps', 'town-web-v72', 'src'), ['.ts', '.tsx']);
    const mounts = files.filter((file) => /<Canvas[\s>]/.test(fs.readFileSync(file, 'utf8')));
    expect(mounts.map((file) => path.relative(REPO_ROOT, file))).toHaveLength(1);
  });
});