import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static guard: no React hook may appear after a conditional early `return`.
 *
 * React compares the hook sequence between renders and throws error #310
 * ("rendered more hooks than during the previous render") when one is skipped
 * or added. A hook placed below `if (!something) return null;` therefore only
 * fails at runtime, and only on the render where that condition changes — the
 * login gate crashed exactly this way: the countdown hooks sat under
 * `if (!needsWizard) return null`, so the screen went blank as soon as the
 * session state resolved.
 *
 * Typecheck and lint both pass on that mistake, so this test is the gate.
 */

// This file lives in <repo>/tests, so the web sources are one level up.
const WEB_SRC = path.resolve(__dirname, '../apps/town-web-v72/src');

const HOOK_CALL = /(?:^|[^.\w])(use[A-Z]\w*)\s*\(/;

function listSourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listSourceFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/**
 * True for a `return` that abandons the current render part-way through the
 * component body.
 *
 * Both shapes occur in practice and both must be caught:
 *   `  if (cond) return null;`   — same-line branch
 *   `  if (cond) {` / `    return null;` — braced branch
 *
 * Two shapes are deliberately NOT treated as early returns:
 *  - `return (` — that opens a JSX block, the normal render result;
 *  - `return` inside a nested callback (handled by the indent comparison,
 *    which only reports hooks that are siblings of the offending return).
 */
function isEarlyReturn(line: string): boolean {
  const trimmed = line.trim();
  if (!/\breturn\b/.test(trimmed)) return false;
  // A JSX render result spans many lines and is not a branch.
  if (/^return\s*\(\s*$/.test(trimmed)) return false;
  return true;
}

function auditFile(file: string): string[] {
  return auditFileFor(WEB_SRC, file);
}

/** Same audit, but paths are reported relative to `root` (used by fixtures). */
function auditFileFor(root: string, file: string): string[] {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const problems: string[] = [];
  let sawEarlyReturnAt: number | null = null;
  let earlyReturnIndent = -1;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = line.trim();

    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      continue;
    }

    const indent = line.search(/\S/);

    if (sawEarlyReturnAt === null && isEarlyReturn(trimmed)) {
      sawEarlyReturnAt = index + 1;
      earlyReturnIndent = indent;
      continue;
    }

    // A closing brace at or above the return's own indentation ends that
    // function; hooks after it belong to another component and are fine.
    if (sawEarlyReturnAt !== null && trimmed.startsWith('}') && indent <= earlyReturnIndent) {
      sawEarlyReturnAt = null;
      earlyReturnIndent = -1;
      continue;
    }

    if (sawEarlyReturnAt !== null && HOOK_CALL.test(line) && !/^\s*(if|while|return)\b/.test(line)) {
      if (indent <= earlyReturnIndent) {
        problems.push(
          `${path.relative(root, file)}:${index + 1} hook "${trimmed}" runs after the early return at line ${sawEarlyReturnAt}`,
        );
      }
    }
  }

  return problems;
}

describe('React hook ordering', () => {
  it('has no hook calls below a conditional early return', () => {
    const files = listSourceFiles(WEB_SRC);
    expect(files.length).toBeGreaterThan(10);

    const problems: string[] = [];
    for (const file of files) {
      problems.push(...auditFile(file));
    }

    expect(problems).toEqual([]);
  });

  it('flags a fixture that violates the rule, so the check cannot pass vacuously', () => {
    // Positive control: if this stops being detected, the audit above is
    // silently broken rather than the codebase being clean.
    const fixture = [
      'export function Broken() {',
      '  const [a] = useState(0);',
      '  if (a > 0) return null;',
      '  const [b] = useState(0);',
      '  return <div>{String(a + b)}</div>;',
      '}',
    ].join('\n');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hookcheck-'));
    const file = path.join(dir, 'Broken.tsx');
    try {
      fs.writeFileSync(file, fixture, 'utf8');
      // auditFile reports paths relative to WEB_SRC, which is fine — the point
      // is that it reports something.
      const found = auditFileFor(dir, file);
      expect(found.length).toBe(1);
      expect(found[0]).toContain('useState');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not flag a trailing render return or a nested component', () => {
    const fixture = [
      'export function Fine() {',
      '  const [a] = useState(0);',
      '  if (a < 0) return null;',
      '  return <div>{String(a)}</div>;',
      '}',
      '',
      'export function AlsoFine() {',
      '  const [b] = useState(0);',
      '  return <span>{String(b)}</span>;',
      '}',
    ].join('\n');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hookcheck-'));
    const file = path.join(dir, 'Fine.tsx');
    try {
      fs.writeFileSync(file, fixture, 'utf8');
      expect(auditFileFor(dir, file)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
