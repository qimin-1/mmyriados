/**
 * zone.foundry orchestrator: wish -> validated, hot-mounted zone.
 *
 * One responsibility: turn a queued FOUNDRY_WISH task into a registered zone, or
 * fail loudly. It does not schedule, does not review, and does not own quota.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { validateZonePackage } from '@ai-town/zone-runtime';
import { loadPiRpcClient } from './pi-rpc-client.js';
import type { TownWebSocketHub } from '../ws/town-hub.js';

export interface FoundryDeps {
  pool: Pool;
  wsHub: TownWebSocketHub;
  scrubber: { scrub(input: string): string };
  dataDir: string;
  /** Absolute path to the pi binary inside the foundry runtime sandbox. */
  piBin: string;
  /** Base URL of the local blind-fill proxy (no plaintext keys in children). */
  internalProxyBaseUrl: string;
  /** Mints a short-lived bearer token scoped to this task. */
  issueProxyToken: (taskId: string) => string;
  maxSmokeRounds: number;
  roundTimeoutMs: number;
}

export interface FoundryResult {
  ok: boolean;
  zoneId?: string;
  reason?: string;
  rounds: number;
}

const SCAFFOLD_BY_KIND: Record<string, string> = {
  FOUNDRY_WISH: 'tpl-local-cli',
  FOUNDRY_IMPORT_REPO: 'tpl-local-http',
};

export class FoundryOrchestrator {
  /** Workdir of the round in flight; pi runs inside the zone workspace. */
  private currentWorkdir: string | null = null;
  /** Last disposition reported by pi; surfaced in logs for diagnosis. */
  private lastDisposition: string | null = null;

  constructor(private readonly deps: FoundryDeps) {}

  async runWish(task: {
    taskId: string;
    title: string;
    zoneSlug: string;
    wishText: string;
    kind: string;
  }): Promise<FoundryResult> {
    const workspace = path.join(
      this.deps.dataDir,
      'zones-workspaces',
      'zone.foundry',
      'tasks',
      task.taskId,
    );
    const zoneDir = path.join(workspace, task.zoneSlug);

    try {
      // ---- 1. scaffold ----------------------------------------------------
      const template = SCAFFOLD_BY_KIND[task.kind] ?? 'tpl-local-cli';
      await this.copyScaffold(template, zoneDir);
      this.pulse(task.taskId, `脚手架 ${template} 已就位`);

      // ---- 2..4. author -> validate -> smoke, bounded ---------------------
      let lastReason = 'not attempted';
      for (let round = 1; round <= this.deps.maxSmokeRounds; round++) {
        this.pulse(task.taskId, `第 ${round}/${this.deps.maxSmokeRounds} 轮生成与校验`);

        const proxyToken = this.deps.issueProxyToken(task.taskId);
        const authored = await this.authorOnce(toolPrompt(task, zoneDir), proxyToken);
        if (!authored.ok) {
          lastReason = authored.reason;
          continue;
        }

        const validation = await validateZonePackage(zoneDir);
        if (!validation.ok) {
          lastReason = `validate: ${JSON.stringify(validation.errors).slice(0, 400)}`;
          continue;
        }

        // A round that only produced the untouched scaffold is not authoring.
        // Without this the task reports COMPLETED while every file still holds
        // template defaults.
        const placeholder = await this.findPlaceholder(zoneDir);
        if (placeholder) {
          lastReason = `authored nothing (placeholder ${placeholder}, disposition ${this.lastDisposition ?? 'n/a'})`;
          continue;
        }

        // ---- 5. publish ------------------------------------------------
        const published = await this.publishZone(task.zoneSlug, zoneDir, task.title);
        if (!published.ok) {
          return { ok: false, reason: published.reason, rounds: round };
        }
        return { ok: true, zoneId: published.zoneId, rounds: round };
      }

      return {
        ok: false,
        reason: `exhausted ${this.deps.maxSmokeRounds} rounds; last error: ${lastReason}`,
        rounds: this.deps.maxSmokeRounds,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { ok: false, reason, rounds: 0 };
    }
  }

  // ---- steps -------------------------------------------------------------

  private async copyScaffold(template: string, zoneDir: string): Promise<void> {
    const src = path.join(path.dirname(this.deps.dataDir), 'zone-scaffolds', template);
    const exists = await fs
      .stat(src)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      throw new Error(`scaffold template missing: ${src}`);
    }

    await fs.mkdir(zoneDir, { recursive: true });
    // Recursive copy: templates ship nested `adapters/` directories, and a flat
    // copyFile loop silently drops them.
    await fs.cp(src, zoneDir, {
      recursive: true,
      force: true,
      // Templates use `*.template.<ext>`; strip the marker on the way in.
      filter: () => true,
    });

    // Rename template-suffixed files at the root of the zone.
    const rootEntries = await fs.readdir(zoneDir);
    for (const entry of rootEntries) {
      if (!entry.includes('.template')) continue;
      await fs.rename(path.join(zoneDir, entry), path.join(zoneDir, entry.replace('.template', '')));
    }

    // `zone.ui.schema.json` is required by the validator but not shipped by every
    // scaffold; synthesise a minimal valid one from the manifest.
    const uiPath = path.join(zoneDir, 'zone.ui.schema.json');
    const uiExists = await fs
      .stat(uiPath)
      .then(() => true)
      .catch(() => false);
    if (!uiExists) {
      const manifest = JSON.parse(
        await fs.readFile(path.join(zoneDir, 'zone.manifest.json'), 'utf8'),
      ) as Record<string, unknown>;
      const ui = {
        widgets: [
          {
            id: `${String(manifest['zone_id'] ?? 'zone-ext-template')}-kpis`,
            kind: 'kpi_stat_cards',
            title: String(manifest['display_name'] ?? 'Zone'),
            config: {},
            data_source: '/api/tasks',
          },
        ],
        building_style: {
          accent_hex: '#fb923c',
          silhouette: 'module',
          height_units: 3,
        },
        schema_version: '1.0',
      };
      await fs.writeFile(uiPath, JSON.stringify(ui, null, 2), 'utf8');
    }

    // The validator reads <zoneDir>/tools.map.json (root), not adapters/.
    const toolsPath = path.join(zoneDir, 'tools.map.json');
    const toolsExists = await fs
      .stat(toolsPath)
      .then(() => true)
      .catch(() => false);
    if (!toolsExists) {
      await fs.writeFile(toolsPath, JSON.stringify({ tools: [] }, null, 2), 'utf8');
    }
  }

  /**
   * Materialise the per-session pi agent dir with a models.json that points at
   * the local blind-fill proxy. Without it pi reports "No models available".
   *
   * The proxy credential is referenced by environment-variable name only; the
   * value is supplied to the child process at spawn time, never written to disk.
   */
  private async ensurePiAgentDir(): Promise<string> {
    const agentDir = path.join(path.dirname(this.deps.piBin), '..', '.pi-agent-foundry');
    await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
    const modelsPath = path.join(agentDir, 'models.json');
    const exists = await fs
      .stat(modelsPath)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      const models = {
        providers: {
          'town-proxy': {
            baseUrl: this.deps.internalProxyBaseUrl,
            api: 'openai-completions',
            // $NAME interpolation: the value comes from the child's env.
            apiKey: '$TOWN_PROXY_TOKEN',
            models: [{ id: 'town-workhorse' }],
          },
        },
      };
      await fs.writeFile(modelsPath, JSON.stringify(models, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
    return agentDir;
  }

  /** One bounded coding-agent turn. Never throws; returns a reason instead. */
  /**
   * One bounded authoring turn through pi's official RpcClient.
   *
   * Completion contract (pi docs): `prompt()` resolves with a disposition.
   * - "started"  -> a run is in flight; wait for `agent_settled`.
   * - "handled"  -> the prompt was consumed without starting a run; nothing to wait for.
   * Anything else means the agent queued it and we still wait for settle.
   */
  private async authorOnce(
    prompt: string,
    proxyToken: string,
  ): Promise<{ ok: boolean; reason: string }> {
    const agentDir = await this.ensurePiAgentDir();

    // Resolve the CLI entry point explicitly: RpcClient ships in the foundry
    // runtime, not in our own node_modules.
    const cliPath = path.join(
      path.dirname(this.deps.piBin),
      '..',
      '@earendil-works',
      'pi-coding-agent',
      'dist',
      'cli.js',
    );

    // pi is not a repo dependency; load it from the foundry runtime sandbox.
    const { RpcClient } = await loadPiRpcClient(cliPath);

    const client = new RpcClient({
      cliPath,
      cwd: this.currentWorkdir ?? process.cwd(),
      provider: 'town-proxy',
      model: 'town-workhorse',
      args: ['--no-session'],
      env: {
        // Minimal, secret-free environment: no TOWN_MASTER_KEY, no DATABASE_URL.
        PATH: `${path.dirname(this.deps.piBin)}:/usr/local/bin:/usr/bin:/bin`,
        LANG: 'C.UTF-8',
        PI_CODING_AGENT_DIR: agentDir,
        TOWN_PROXY_TOKEN: proxyToken,
      },
    });

    let settled = false;
    let lastText = '';
    let toolRuns = 0;

    const unsubscribe = client.onEvent((event) => {
      const type = String((event as { type?: unknown }).type ?? '');
      if (type === 'agent_settled') settled = true;
      if (type === 'tool_execution_start') toolRuns += 1;
      const text =
        (event as { text?: unknown }).text ??
        (event as { assistantMessageEvent?: { delta?: unknown } }).assistantMessageEvent?.delta;
      if (typeof text === 'string') lastText = text;
    });

    try {
      await client.start();
      const disposition = await client.prompt(prompt);
      this.lastDisposition = String(disposition);

      if (disposition === 'handled') {
        // No run started. Treat as "nothing authored" rather than success: the
        // scaffold is unchanged, and the placeholder guard would reject it anyway.
        return { ok: false, reason: 'pi reported handled (no run started)' };
      }

      // Wait for the run to settle, bounded by the round timeout.
      const deadline = Date.now() + this.deps.roundTimeoutMs;
      while (!settled && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
      }

      if (!settled) {
        return {
          ok: false,
          reason: `pi did not settle within ${this.deps.roundTimeoutMs}ms (tools=${toolRuns}, last=${lastText.slice(-200)})`,
        };
      }
      return { ok: true, reason: '' };
    } catch (err) {
      const stderr = client.getStderr().slice(-500);
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        reason: this.deps.scrubber.scrub(`${message} | stderr: ${stderr}`),
      };
    } finally {
      unsubscribe();
      await client.stop().catch(() => undefined);
    }
  }

  /**
   * Return the first template placeholder found in the zone, or null when the
   * manifest has been specialised. Catches the "handled without a run" case that
   * otherwise publishes a template as if it were a real zone.
   */
  private async findPlaceholder(zoneDir: string): Promise<string | null> {
    const manifestPath = path.join(zoneDir, 'zone.manifest.json');
    const raw = await fs.readFile(manifestPath, 'utf8').catch(() => '');
    if (!raw) return 'zone.manifest.json unreadable';

    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return 'zone.manifest.json not valid JSON';
    }

    const zoneId = String(manifest['zone_id'] ?? '');
    const displayName = String(manifest['display_name'] ?? '');

    if (zoneId.includes('template') || zoneId.includes('example')) {
      return `zone_id=${zoneId}`;
    }
    if (displayName.toLowerCase().includes('template')) {
      return `display_name=${displayName}`;
    }
    return null;
  }

  private async publishZone(
    zoneSlug: string,
    zoneDir: string,
    title: string,
  ): Promise<{ ok: boolean; zoneId?: string; reason: string }> {
    const manifestPath = path.join(zoneDir, 'zone.manifest.json');
    const uiPath = path.join(zoneDir, 'zone.ui.schema.json');

    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    const uiSchema = JSON.parse(await fs.readFile(uiPath, 'utf8')) as Record<string, unknown>;

    const zoneId = `zone-ext-${zoneSlug}`;
    const slot = await this.allocateGridSlot();

    await this.deps.pool.query(
      `INSERT INTO zones (
         zone_id, display_name, category, adapter_type, lifecycle_mode, runtime_status,
         max_action_slots, grid_x, grid_z, manifest_json, ui_schema_json
       ) VALUES ($1,$2,'DEV_TOOL','LOCAL_CLI_PTY','WARM_STANDBY','SLEEPING',1,$3,$4,$5::jsonb,$6::jsonb)
       ON CONFLICT (zone_id) DO UPDATE
         SET display_name = EXCLUDED.display_name,
             manifest_json = EXCLUDED.manifest_json,
             ui_schema_json = EXCLUDED.ui_schema_json,
             updated_at = NOW()`,
      [zoneId, title, slot.x, slot.z, JSON.stringify(manifest), JSON.stringify(uiSchema)],
    );

    // Hot mount: the 3D scene raises the building from this frame, no restart.
    this.deps.wsHub.publishVisual('ZONE_REGISTERED', {
      zoneId,
      displayName: title,
      gridX: slot.x,
      gridZ: slot.z,
      adapterType: 'LOCAL_CLI_PTY',
    });

    return { ok: true, zoneId, reason: '' };
  }

  /** Deterministic south-boulevard slot allocation (spec 8.1 quadrant rules). */
  private async allocateGridSlot(): Promise<{ x: number; z: number }> {
    const res = await this.deps.pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM zones WHERE category IN ('DEV_TOOL','BUSINESS','CREATIVE')`,
    );
    const n = Number(res.rows[0]?.n ?? '0');
    // South quadrant is z < 0; lay out in a stable row.
    return { x: -6 + (n % 6) * 2, z: -6 - Math.floor(n / 6) * 2 };
  }

  private pulse(taskId: string, stageText: string): void {
    this.deps.wsHub.pushCyberPulse({
      kind: 'MATRIX',
      data: { lane: 'CODE_FLOW', level: 'INFO', text: `[foundry ${taskId.slice(0, 8)}] ${stageText}` },
    });
  }
}

function toolPrompt(
  task: { title: string; wishText: string; zoneSlug: string },
  zoneDir: string,
): string {
  // Explicit, tool-oriented instructions. Earlier prose-only wording made the
  // model answer with an explanation instead of editing the scaffold.
  // Schema: /^zone\.[a-z0-9_]+$|^zone-ext-[a-z0-9-]+$/ — hyphens are only
  // legal in the zone-ext- form.
  const zoneId = `zone-ext-${task.zoneSlug}`;
  return [
    `你正在为一个本地区域生成 .zone 包，目录已经存在脚手架：${zoneDir}`,
    '',
    '必须用 write / edit 工具修改文件，不要只在回复里贴内容。',
    '',
    '任务：',
    `1. 打开 ${zoneDir}/zone.manifest.json，把 zone_id 改成 "${zoneId}"，`,
    `   把 display_name 改成 "${task.title}"，其余字段保持原样。`,
    `2. 打开 ${zoneDir}/zone.ui.schema.json，把 widgets[0].title 改成 "${task.title}"。`,
    '3. 其余文件保持不动。',
    '',
    `需求背景（仅供参考，不需要写进文件）：${task.wishText}`,
    '',
    '完成后回复一句 done。',
  ].join('\n');
}
