import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildCleanSubprocessEnv } from '@ai-town/zone-runtime';
import type { TownWebSocketHub } from '../ws/town-hub.js';

const execFileAsync = promisify(execFile);

/**
 * Rebuilds per-zone dependency environments after a restore (spec 8.3 #12).
 *
 * A restore intentionally excludes `node_modules`, `.venv` and `runtime`, because
 * shipping them across machines is both huge and wrong (native builds, absolute
 * paths). That means the restored tree has manifests but no dependencies, and
 * without this rebuild every zone would come back unable to start.
 *
 * Two things this deliberately does *not* do: inherit the server's environment,
 * and run package install scripts. A restored zone tree is untrusted input, and
 * `pnpm install` without these guards would let it read `TOWN_MASTER_KEY` and
 * `DATABASE_URL` from our own environment and run arbitrary postinstall code
 * with them.
 */
export interface ZoneEnvRebuilderDeps {
  zonesRoot: string;
  wsHub: TownWebSocketHub;
  /** Injectable for tests; production passes execFileAsync with the clean env. */
  run?: (
    file: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
  ) => Promise<void>;
  /** Reports whether a binary is on PATH. */
  hasTool?: (name: string) => Promise<boolean>;
  /** How many zones install at once. The spec asks for parallel, not unbounded. */
  concurrency?: number;
}

export interface ZoneEnvResult {
  readonly zoneDir: string;
  readonly status: 'REBUILT' | 'SKIPPED_NO_MANIFEST' | 'MISSING_TOOLCHAIN' | 'FAILED';
  readonly tool?: string;
  readonly detail?: string;
}

async function defaultRun(
  file: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  await execFileAsync(file, args, { cwd, timeout: 300_000, env });
}

async function defaultHasTool(name: string): Promise<boolean> {
  try {
    await execFileAsync('which', [name], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Where a zone keeps a Node manifest: the zone root, or its two dependency roots. */
function nodeManifestDirs(zoneDir: string): string[] {
  return [
    zoneDir,
    path.join(zoneDir, 'runtime'),
    path.join(zoneDir, 'zones-workspaces', path.basename(zoneDir)),
  ];
}

export class ZoneEnvRebuilder {
  private running = false;

  constructor(private readonly deps: ZoneEnvRebuilderDeps) {}

  isRunning(): boolean {
    return this.running;
  }

  /** Rebuild every zone under `zonesRoot`. Safe to call once per restore. */
  async rebuildAll(): Promise<ZoneEnvResult[]> {
    if (this.running) return [];
    this.running = true;

    const run = this.deps.run ?? defaultRun;
    const hasTool = this.deps.hasTool ?? defaultHasTool;
    const results: ZoneEnvResult[] = [];

    try {
      const entries = await fs.readdir(this.deps.zonesRoot, { withFileTypes: true });
      const zoneDirs = entries
        .filter((e) => e.isDirectory())
        .map((e) => path.join(this.deps.zonesRoot, e.name));

      this.deps.wsHub.publishVisual('ZONE_ENV_REBUILD_STARTED', { total: zoneDirs.length });

      // Installs are IO-bound and independent; a restore of ten zones used to
      // take the sum of all ten. Progress is still reported by completed count.
      const queue = [...zoneDirs];
      let done = 0;
      const workerCount = Math.max(
        1,
        Math.min(this.deps.concurrency ?? 3, zoneDirs.length || 1),
      );

      const worker = async (): Promise<void> => {
        for (;;) {
          const zoneDir = queue.shift();
          if (!zoneDir) return;
          const result = await this.rebuildOne(zoneDir, run, hasTool);
          results.push(result);
          done += 1;
          this.deps.wsHub.publishVisual('ZONE_ENV_REBUILD_PROGRESS', {
            done,
            total: zoneDirs.length,
            zoneDir: path.basename(zoneDir),
            status: result.status,
          });
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      this.deps.wsHub.publishVisual('ZONE_ENV_REBUILD_FINISHED', {
        rebuilt: results.filter((r) => r.status === 'REBUILT').length,
        failed: results.filter((r) => r.status === 'FAILED').length,
        missingToolchain: results.filter((r) => r.status === 'MISSING_TOOLCHAIN').length,
      });
      return results;
    } finally {
      this.running = false;
    }
  }

  private async rebuildOne(
    zoneDir: string,
    run: (
      file: string,
      args: string[],
      cwd: string,
      env: Record<string, string>,
    ) => Promise<void>,
    hasTool: (name: string) => Promise<boolean>,
  ): Promise<ZoneEnvResult> {
    const home = path.join(os.tmpdir(), 'town-zone-rebuild-home');
    await fs.mkdir(home, { recursive: true });
    const env = buildCleanSubprocessEnv({ taskHomeDir: home });

    for (const dir of nodeManifestDirs(zoneDir)) {
      const manifest = path.join(dir, 'package.json');
      if (!(await exists(manifest))) continue;

      if (!(await hasTool('pnpm'))) {
        return { zoneDir, status: 'MISSING_TOOLCHAIN', tool: 'pnpm' };
      }
      try {
        // --ignore-workspace: each zone runtime is its own install root, and the
        // repo workspace must not absorb it.
        // --ignore-scripts: a restored tree is untrusted; its install scripts do
        // not get to run with this process's environment.
        await run(
          'pnpm',
          ['install', '--prod', '--ignore-workspace', '--ignore-scripts'],
          dir,
          env,
        );
        return { zoneDir, status: 'REBUILT', tool: 'pnpm' };
      } catch (err) {
        return {
          zoneDir,
          status: 'FAILED',
          tool: 'pnpm',
          detail: err instanceof Error ? err.message.slice(0, 300) : 'install failed',
        };
      }
    }

    // Python runtime: pyproject/requirements beside a .venv-less tree.
    const pyproject = path.join(zoneDir, 'pyproject.toml');
    const requirements = path.join(zoneDir, 'requirements.txt');
    const hasPyManifest = (await exists(pyproject)) || (await exists(requirements));
    if (hasPyManifest) {
      if (!(await hasTool('uv'))) {
        return { zoneDir, status: 'MISSING_TOOLCHAIN', tool: 'uv' };
      }
      try {
        const args = (await exists(pyproject))
          ? ['sync']
          : ['pip', 'install', '-r', 'requirements.txt'];
        await run('uv', args, zoneDir, env);
        return { zoneDir, status: 'REBUILT', tool: 'uv' };
      } catch (err) {
        return {
          zoneDir,
          status: 'FAILED',
          tool: 'uv',
          detail: err instanceof Error ? err.message.slice(0, 300) : 'install failed',
        };
      }
    }

    return { zoneDir, status: 'SKIPPED_NO_MANIFEST' };
  }
}