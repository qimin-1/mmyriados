import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkFiles(
  dir: string,
  options: { extensions?: string[]; ignoreDirs?: Set<string> } = {},
): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const ignoreDirs = options.ignoreDirs ?? new Set(['node_modules', 'dist', '.git', 'build', '.gradle']);

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (ignoreDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, options));
    } else if (entry.isFile()) {
      if (!options.extensions || options.extensions.some((ext) => entry.name.endsWith(ext))) {
        results.push(full);
      }
    }
  }
  return results;
}

function walkDirs(dir: string, ignoreDirs = new Set(['node_modules', 'dist', '.git'])): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || ignoreDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    results.push(full, ...walkDirs(full, ignoreDirs));
  }
  return results;
}

describe('AI Town OS Architecture Anti-Drift Rails', () => {
  it('has zero pre-written commerce, quant, media, or news directories/modules', () => {
    const forbiddenNames = new Set(['commerce', 'quant', 'media', 'news']);
    const roots = ['packages', 'apps', 'zone-scaffolds'];

    const violations: string[] = [];
    for (const root of roots) {
      const absRoot = path.join(REPO_ROOT, root);
      for (const dir of walkDirs(absRoot)) {
        const base = path.basename(dir).toLowerCase();
        if (forbiddenNames.has(base)) {
          violations.push(path.relative(REPO_ROOT, dir));
        }
      }
      for (const file of walkFiles(absRoot, { extensions: ['.ts', '.tsx', '.js', '.mjs', '.py'] })) {
        const stem = path.basename(file, path.extname(file)).toLowerCase();
        if (forbiddenNames.has(stem)) {
          violations.push(path.relative(REPO_ROOT, file));
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('enforces exact 35 CREATE TABLE statements and trg_archive_events_immutable in 0001_init_35_tables.sql', () => {
    const sqlPath = path.join(REPO_ROOT, 'packages/kernel-core/migrations/0001_init_35_tables.sql');
    expect(fs.existsSync(sqlPath)).toBe(true);
    const sql = fs.readFileSync(sqlPath, 'utf8');

    const createTableMatches = sql.match(/CREATE TABLE\s+/g) ?? [];
    expect(createTableMatches.length).toBe(35);
    expect(sql).toContain('CREATE TRIGGER trg_archive_events_immutable');
    expect(sql).toContain('BEFORE UPDATE OR DELETE ON archive_events');
  });

  it('never spreads ...process.env in packages/zone-runtime/src/', () => {
    const runtimeSrc = path.join(REPO_ROOT, 'packages/zone-runtime/src');
    const files = walkFiles(runtimeSrc, { extensions: ['.ts'] });
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (/\.\.\.\s*process\.env/.test(content)) {
        violations.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it('forbids mem0ai, pixi.js, and @react-three/drei ^9 in all package.json manifests', () => {
    const pkgFiles = [
      path.join(REPO_ROOT, 'package.json'),
      ...walkFiles(path.join(REPO_ROOT, 'packages'), { extensions: ['package.json'] }),
      ...walkFiles(path.join(REPO_ROOT, 'apps'), { extensions: ['package.json'] }),
      ...walkFiles(path.join(REPO_ROOT, 'zone-scaffolds'), { extensions: ['package.json'] }),
    ].filter((p) => fs.existsSync(p));

    const violations: string[] = [];
    for (const pkgPath of pkgFiles) {
      const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...(raw.dependencies ?? {}), ...(raw.devDependencies ?? {}) };
      if ('mem0ai' in allDeps) {
        violations.push(`${path.relative(REPO_ROOT, pkgPath)}: forbidden mem0ai`);
      }
      if ('pixi.js' in allDeps) {
        violations.push(`${path.relative(REPO_ROOT, pkgPath)}: forbidden pixi.js`);
      }
      const dreiVersion = allDeps['@react-three/drei'];
      if (dreiVersion && /(^|\D)9(\.|$)/.test(dreiVersion)) {
        violations.push(`${path.relative(REPO_ROOT, pkgPath)}: forbidden @react-three/drei ${dreiVersion}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('keeps every .ts/.tsx source file under packages/ and apps/ <= 800 lines', () => {
    const targets = ['packages', 'apps'];
    const oversized: Array<{ file: string; lines: number }> = [];

    for (const root of targets) {
      const files = walkFiles(path.join(REPO_ROOT, root), { extensions: ['.ts', '.tsx'] });
      for (const file of files) {
        const lineCount = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
        if (lineCount > 800) {
          oversized.push({ file: path.relative(REPO_ROOT, file), lines: lineCount });
        }
      }
    }

    expect(oversized).toEqual([]);
  });
});
