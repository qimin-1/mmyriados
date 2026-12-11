/**
 * Bridges a zone's installed manifest to the process supervisor.
 *
 * `ProcessSupervisor.ensureZoneAwake` and `invokeLocalHttpTool` were both
 * implemented and neither had a caller: a `LOCAL_HTTP_SERVICE` zone could never
 * be woken, and its tools could never be invoked, so that adapter type was
 * declarable but dead. The CLI adapter worked because `runZoneTool` spawned a
 * one-shot process directly.
 *
 * The manifest is the only source of truth for how to start a zone — the foundry
 * writes it (`entrypoint.bin` / `entrypoint.args`) — so the spec is built from
 * the installed copy, never from the database row.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BwrapSandboxOptions,
  ProcessSupervisor,
  ZoneProcessSpec,
} from '@ai-town/zone-runtime';
import type { Pool } from 'pg';

export type ZoneHttpAdapter = 'LOCAL_CLI_PTY' | 'LOCAL_HTTP_SERVICE';

export interface ZoneRuntimeManifest {
  readonly adapterType: ZoneHttpAdapter;
  readonly lifecycleMode: 'ALWAYS_ON' | 'WARM_STANDBY' | 'EPHEMERAL_JOB';
  readonly bin: string;
  readonly args: readonly string[];
  readonly healthPath?: string;
  readonly idleSleepSec?: number;
  readonly startupTimeoutMs?: number;
}

/**
 * Resolves a zone directory and proves it stays inside the zone root.
 *
 * `zoneId` reaches this module from an agent's tool call, so `../` in it would
 * otherwise read or spawn from anywhere the process can reach.
 */
export function resolveZoneDir(dataDir: string, zoneId: string): string | null {
  const root = path.resolve(dataDir, 'zones');
  const target = path.resolve(root, zoneId);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  // A single path segment only: no separators, no parent hops.
  if (zoneId.includes('/') || zoneId.includes('\\') || zoneId.includes('..')) return null;
  return target;
}

/** Reads the runtime half of `<zoneDir>/zone.manifest.json`. */
export async function readZoneRuntimeManifest(
  zoneDir: string,
): Promise<ZoneRuntimeManifest | null> {
  try {
    const raw = await fs.readFile(path.join(zoneDir, 'zone.manifest.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entry = (parsed['entrypoint'] ?? {}) as Record<string, unknown>;
    const bin = typeof entry['bin'] === 'string' ? entry['bin'] : '';
    if (bin.length === 0) return null;
    const adapter = String(parsed['adapter_type'] ?? 'LOCAL_CLI_PTY');
    const lifecycle = String(parsed['lifecycle_mode'] ?? 'WARM_STANDBY');
    return {
      adapterType: adapter === 'LOCAL_HTTP_SERVICE' ? 'LOCAL_HTTP_SERVICE' : 'LOCAL_CLI_PTY',
      lifecycleMode:
        lifecycle === 'ALWAYS_ON' || lifecycle === 'EPHEMERAL_JOB'
          ? lifecycle
          : 'WARM_STANDBY',
      bin,
      args: Array.isArray(entry['args']) ? (entry['args'] as unknown[]).map(String) : [],
      ...(typeof parsed['health_path'] === 'string' ? { healthPath: parsed['health_path'] } : {}),
      ...(typeof parsed['idle_sleep_sec'] === 'number'
        ? { idleSleepSec: parsed['idle_sleep_sec'] }
        : {}),
      ...(typeof parsed['startup_timeout_ms'] === 'number'
        ? { startupTimeoutMs: parsed['startup_timeout_ms'] }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Stages the artifacts a task asked for into its `/depot_in` directory.
 *
 * `DepotService.stageForTask` existed and had no caller, so the bwrap sandbox's
 * read-only `/depot_in` mount was always empty: a task that referenced an
 * artifact in `objective_spec.depotInputs` got a path to nothing.
 */
export async function stageDepotInputsForTask(input: {
  readonly pool: Pool;
  readonly depot: { stageForTask(uri: string, targetDir: string): Promise<unknown> };
  readonly taskId: string;
  readonly targetDir: string;
}): Promise<string[]> {
  const res = await input.pool
    .query<{ inputs: unknown }>(
      "SELECT objective_spec -> 'depotInputs' AS inputs FROM tasks WHERE task_id = $1",
      [input.taskId],
    )
    .catch(() => null);
  const raw = res?.rows[0]?.inputs;
  if (!Array.isArray(raw)) return [];

  const staged: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    try {
      await input.depot.stageForTask(entry, input.targetDir);
      staged.push(entry);
    } catch {
      // A broken artifact must not fail the tool call; the tool reports the
      // missing file itself, which is the information the model needs.
    }
  }
  return staged;
}

/**
 * Wakes a `LOCAL_HTTP_SERVICE` zone and returns its loopback base URL.
 *
 * Returns a reason instead of throwing: the dispatcher turns it into a tool
 * result the model can read, and a zone that fails to boot is information.
 */
/**
 * Builds the sandbox options, binding only paths that exist.
 *
 * bwrap refuses to start when a bind source is missing and reports it as a bare
 * "Can't bind mount" on stderr, which surfaces to the operator as a generic zone
 * startup failure with no cause. The runtime dir is the case that bit: an HTTP zone
 * the foundry assembled often has no `runtime/` at all (a pure-stdlib Python service
 * needs none), so an unconditional read-only bind made every such zone fail to start
 * once the sandbox was switched on by default.
 */
async function buildZoneSandbox(
  zoneDir: string,
  workspace: string,
  depotInDir: string | undefined,
): Promise<BwrapSandboxOptions> {
  const roBinds: Array<{ src: string; dest: string }> = [];
  /*
   * The zone's own runtime dir carries its `.venv`. Mounted read-only it keeps the
   * interpreter usable while denying writes to the package itself — the point of
   * sandboxing a package nobody reviewed.
   */
  const runtimeDir = path.join(zoneDir, 'runtime');
  try {
    await fs.access(runtimeDir);
    roBinds.push({ src: runtimeDir, dest: '/zone_runtime' });
  } catch {
    // No runtime dir: nothing to mount, and that is not an error.
  }
  return {
    enabled: true,
    bwrapBin: 'bwrap',
    taskWorkspaceDir: workspace,
    // Same derivation as the CLI path: mask the deployment's credential files.
    deploymentRoot: path.resolve(zoneDir, '..', '..', '..'),
    ...(depotInDir ? { depotInDir } : {}),
    ...(roBinds.length > 0 ? { extraRoBinds: roBinds } : {}),
  };
}

export async function ensureZoneHttpAwake(input: {
  readonly supervisor: ProcessSupervisor;
  readonly dataDir: string;
  readonly workspaceRoot: string;
  readonly zoneId: string;
  readonly taskId: string;
  /**
   * Read-only depot mount for the sandbox, when the town has one.
   *
   * Absent means the zone simply cannot see the depot — which is the safe default
   * for a package whose provenance is a random repository.
   */
  readonly depotInDir?: string;
  /**
   * Set false only for a zone the operator has explicitly exempted.
   *
   * The sandbox is on by default because a `LOCAL_HTTP_SERVICE` zone is an
   * unrtrusted package: the foundry assembles it from a repo nobody reviewed, and
   * without a sandbox it runs as the server's uid with the whole filesystem
   * readable — including `.env` and the vault file.
   */
  readonly sandbox?: boolean;
  /**
   * Vault secrets the zone's manifest declares, already filtered by the vault's
   * per-zone allow-list.
   *
   * Optional so the bridge can still be built without a vault (tests, processes
   * that mount no secrets); when absent the service starts with no injected
   * secrets, which is the old behaviour.
   */
  readonly secrets?: Readonly<Record<string, string>>;
}): Promise<{ ok: true; baseUrl: string | undefined } | { ok: false; reason: string }> {
  const zoneDir = resolveZoneDir(input.dataDir, input.zoneId);
  if (!zoneDir) {
    return { ok: false, reason: `zone id ${input.zoneId} is not a valid zone directory name` };
  }
  const manifest = await readZoneRuntimeManifest(zoneDir);
  if (!manifest) {
    return { ok: false, reason: `zone ${input.zoneId} has no readable entrypoint in its manifest` };
  }
  if (manifest.adapterType !== 'LOCAL_HTTP_SERVICE') {
    return { ok: false, reason: `zone ${input.zoneId} is not a LOCAL_HTTP_SERVICE zone` };
  }

  const workspaceRoot = path.resolve(input.workspaceRoot);
  const workspace = path.resolve(workspaceRoot, input.zoneId, 'tasks', input.taskId);
  if (!workspace.startsWith(workspaceRoot + path.sep)) {
    return { ok: false, reason: 'task workspace resolved outside the zone workspace root' };
  }
  await fs.mkdir(workspace, { recursive: true });

  const sandboxed = input.sandbox !== false;
  const spec: ZoneProcessSpec = {
    zoneId: input.zoneId,
    adapterType: 'LOCAL_HTTP_SERVICE',
    lifecycleMode: manifest.lifecycleMode,
    bin: manifest.bin,
    args: manifest.args,
    cwd: zoneDir,
    /*
     * Filesystem isolation for a package nobody reviewed.
     *
     * `ProcessSupervisor` has always supported this (`spec.bwrap` →
     * `buildBwrapArgs`); no caller ever set it, so every HTTP zone ran as the
     * server's uid with the deployment's `.env` readable. The whole root stays
     * visible read-only so the interpreter and its libraries still resolve, the
     * zone's own runtime dir is read-only too (its `.venv` must be usable but not
     * writable), and only the task workspace is mounted read-write.
     */
    ...(sandboxed
      ? { bwrap: await buildZoneSandbox(zoneDir, workspace, input.depotInDir) }
      : {}),
    envOptions: {
      taskHomeDir: workspace,
      // The zone's own runtime dir is what makes `.venv/bin` visible in PATH.
      zoneRuntimeDir: path.join(zoneDir, 'runtime'),
      // An HTTP service almost always needs its credentials to boot, so they are
      // injected at start rather than only on a per-call basis.
      ...(input.secrets && Object.keys(input.secrets).length > 0
        ? { approvedVaultSecrets: input.secrets }
        : {}),
    },
    ...(manifest.healthPath ? { healthPath: manifest.healthPath } : {}),
    ...(manifest.idleSleepSec !== undefined ? { idleSleepSec: manifest.idleSleepSec } : {}),
    ...(manifest.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: manifest.startupTimeoutMs }
      : {}),
  };

  try {
    const awake = await input.supervisor.ensureZoneAwake(spec);
    return { ok: true, baseUrl: awake.baseUrl };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : `zone ${input.zoneId} failed to start`,
    };
  }
}