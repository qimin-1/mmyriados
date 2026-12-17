/**
 * V7.2 Chapter 09 independent reference checkers for `REFERENCE_CHECK` zone probes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** Spec §09.2 rule: LF-delimited, empty string -> 0, non-empty without trailing LF counts final line. */
export function countLfLines(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split('\n');
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

export async function verifyLineCountReference(input: {
  readonly checker: string;
  readonly artifactRef: string;
  readonly assignedRoots: readonly string[];
  readonly reportedLines: number;
}): Promise<{ ok: boolean; reason?: string; actualLines?: number }> {
  if (input.checker !== 'builtin.line_count_v1') {
    return { ok: false, reason: `UNKNOWN_CHECKER: ${input.checker}` };
  }
  const ref = input.artifactRef.trim();
  if (!ref || ref.includes('..')) {
    return { ok: false, reason: 'UNAUTHORIZED_OR_INVALID_ARTIFACT_REF' };
  }
  const normalizedRef = ref.startsWith('depot://') ? ref.slice('depot://'.length) : ref;
  let resolvedPath: string | null = null;
  for (const root of input.assignedRoots) {
    const absRoot = path.resolve(root);
    const candidate = path.resolve(absRoot, normalizedRef);
    if (candidate.startsWith(absRoot + path.sep)) {
      resolvedPath = candidate;
      break;
    }
  }
  if (!resolvedPath) {
    return { ok: false, reason: 'ARTIFACT_NOT_IN_ASSIGNED_DEPOT' };
  }
  try {
    const content = await fs.readFile(resolvedPath, 'utf8');
    const actualLines = countLfLines(content);
    if (actualLines !== input.reportedLines) {
      return {
        ok: false,
        actualLines,
        reason: `LINE_COUNT_MISMATCH: expected ${actualLines}, reported ${input.reportedLines}`,
      };
    }
    return { ok: true, actualLines };
  } catch (err) {
    return { ok: false, reason: `ARTIFACT_UNREADABLE: ${err instanceof Error ? err.message : String(err)}` };
  }
}
