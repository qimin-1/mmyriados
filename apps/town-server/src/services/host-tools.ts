/**
 * Which host CLIs the foundry may tell the agent about.
 *
 * Spec §7.2.1 wants the scout to prefer a real implementation already installed
 * on the box. The orchestrator accepts that list as an input, and nothing ever
 * supplied one, so every build was coached with "standard library only" — the
 * exact opposite of wrapping an installed tool.
 *
 * Probing is a path lookup, never an execution: a missing binary must not spawn
 * anything during boot.
 *
 * Kept next to the orchestrator rather than in `index.ts` so the entrypoint
 * stays under the 800-line architecture rail.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Directories searched, in the order an operator's PATH would usually have them. */
const SEARCH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin'] as const;

/** Tools a generated adapter is allowed to assume when present. */
export const HOST_TOOL_CANDIDATES = [
  'jq',
  'git',
  'python3',
  'node',
  'bash',
  'curl',
  'wget',
  'ffmpeg',
  'magick',
  'convert',
] as const;

/** True when `name` is an executable file in one of the search directories. */
function isExecutable(name: string): boolean {
  for (const dir of SEARCH_DIRS) {
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      // Not in this directory; try the next one.
    }
  }
  return false;
}

/**
 * Lists the host binaries that exist right now.
 *
 * Called once per build publish, not once per process: an operator who installs
 * a tool should see the next build use it without a restart.
 */
export function probeHostTools(): string[] {
  return HOST_TOOL_CANDIDATES.filter(isExecutable);
}