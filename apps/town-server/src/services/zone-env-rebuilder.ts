import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TownWebSocketHub } from '../ws/town-hub.js';

const execFileAsync = promisify(execFile);

/**
 * Rebuilds per-zone dependency environments after a restore (spec 8.3 #12).
 *
 * A restore intentionally excludes `node_modules`, `.venv` and `runtime`, because
 * shipping them across machines is both huge and wrong (native builds, absolute
 * paths). That means the restored tree has manifests but no dependencies, and
 * without this rebuild every zone would come back unable to start.
 */
export interface ZoneEnvRebuilderDeps {
  zonesRoot: string;
  wsHub: TownWebSocketHub;
  /** Injectable for tests; production passes execFileAsync. */
  run?: (file: string, args: string[], cwd: string) => Promise<void>;
  /** Reports whether a binary is on PATH. */
  hasTool?: (name: string) => Promise<boolean>;
}

export interface ZoneEnvResult {
  readonly zoneDir: string;
  readonly status: 'REBUILT' | 'SKIPPED_NO_MANIFEST' | 'MISSING_TOOLCHAIN' | 'FAILED';
  readonly tool?: string;
  readonly detail?: string;
}

async function defaultRun(file: string, args: string[], cwd: string): Promise<void> {
  await execFileAsync(file, args, { cwd, timeout: 300_000 });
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
      const zoneDirs = entries.filter((e) => e.isDirectory()).map((e) => path.join(this.deps.zonesRoot, e.name));

      this.deps.wsHub.publishVisual('ZONE_ENV_REBUILD_STARTED', { total: zoneDirs.length });

      for (const [index, zoneDir] of zoneDirs.entries()) {
        const result = await this.rebuildOne(zoneDir, run, hasTool);
        results.push(result);
        this.deps.wsHub.publishVisual('ZONE_ENV_REBUILD_PROGRESS', {
          done: index + 1,
          total: zoneDirs.length,
          zoneDir: path.basename(zoneDir),
          status: result.status,
        });
      }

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
    run: (file: string, args: string[], cwd: string) => Promise<void>,
    hasTool: (name: string) => Promise<boolean>,
  ): Promise<ZoneEnvResult> {
    // Node runtime: `runtime/` and `zones-workspaces/` are the two conventional
    // dependency roots inside a zone.
    for (const sub of ['runtime', path.join('zones-workspaces', path.basename(zoneDir))]) {
      const dir = path.join(zoneDir, sub);
      const manifest = path.join(dir, 'package.json');
      if (!(await exists(manifest))) continue;

      if (!(await hasTool('pnpm'))) {
        return { zoneDir, status: 'MISSING_TOOLCHAIN', tool: 'pnpm' };
      }
      try {
        // --ignore-workspace: each zone runtime is its own install root, and the
        // repo workspace must not absorb it.
        await run('pnpm', ['install', '--prod', '--ignore-workspace'], dir);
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
        const args = (await exists(pyproject)) ? ['sync'] : ['pip', 'install', '-r', 'requirements.txt'];
        await run('uv', args, zoneDir);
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
