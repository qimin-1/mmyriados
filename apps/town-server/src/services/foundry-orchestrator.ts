import { syncFoundryZoneOutcome } from './v72-engine-hooks.js';
/**
 * zone.foundry orchestrator: wish -> validated, hot-mounted zone.
 *
 * One responsibility: turn a queued FOUNDRY_* task into a registered zone, or fail
 * loudly. It does not schedule, does not review, and does not own quota.
 *
 * Each authoring round does five things, and a failure at any step feeds its real
 * error into the next prompt:
 *   1. ask the agent to build a runnable package   (foundry-prompt.ts)
 *   2. statically validate the package             (zone-runtime validator)
 *   3. assert tools.map.json declares a real tool  (foundry-smoke.ts)
 *   4. really run that tool, require exit 0 + output
 *   5. publish with a collision-free grid slot     (foundry-grid.ts)
 *
 * Five failed rounds is a hard stop: a half-built zone is never published.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { validateZonePackage } from '@ai-town/zone-runtime';
import type { Pool } from 'pg';

import type { FoundryAuthor } from './foundry-author.js';
import { allocateSlot, resolveCollisions } from './foundry-grid.js';
import { isSafeSlug, safeJoin } from './foundry-paths.js';
import { authoringPrompt, retryPrompt, type PromptTask } from './foundry-prompt.js';
import {
  listOccupiedSlots,
  linkFoundryEdge,
  registerNexusNode,
  relocateZone,
  upsertZone,
} from './foundry-repo.js';
import { smokeTestTool, validateToolsMap } from './foundry-smoke.js';
import { runProcessWithTimeout } from './foundry-process.js';
import type { TownWebSocketHub } from '../ws/town-hub.js';

export interface FoundryDeps {
  pool: Pool;
  wsHub: TownWebSocketHub;
  scrubber: { scrub(input: string): string };
  dataDir: string;
  /** Drives the coding agent for one round; see foundry-author.ts. */
  author: FoundryAuthor;
  maxSmokeRounds: number;
  roundTimeoutMs: number;
  /** Clones an upstream repo for an import task. */
  cloneUpstream?: (
    repoUrl: string,
    targetDir: string,
    branch?: string,
  ) => Promise<{ commitSha: string; files: string[]; license?: string; branch?: string }>;
  /** Host binaries the generated adapter may rely on. */
  probeHostTools?: () => Promise<string[]>;
  /**
   * Prior-art search for a wish.
   *
   * Absent means "build from scratch", which is what a host with no outbound network
   * wants. The entrypoint supplies `scoutForWish`; a test supplies neither.
   */
  scoutForWish?: (wishText: string) => Promise<{
    ok: boolean;
    candidates: ReadonlyArray<{
      fullName: string;
      htmlUrl: string;
      description: string;
      license: string | null;
      licenseClass: string;
      fit: number;
    }>;
    recommendation: 'import' | 'self-build' | 'needs-owner-approval';
    reason: string;
  }>;
  /**
   * Admission gate for a new zone (spec §1.3, `NEW_ZONE_INSTALL`).
   *
   * Absent means "register immediately", which is what a host without an
   * autonomy setting wants; the entrypoint supplies the real gate.
   */
  gateZoneRegister?: (input: {
    zoneId: string;
    displayName: string;
    stagedDir: string;
    /** The task that is building this zone, so the approval can resume it. */
    taskId: string;
  }) => Promise<{ requiresApproval: boolean; approvalId?: string; reason: string }>;
  /**
   * Parks a build whose manifest names secrets the vault does not have
   * (spec §7.2 step 4). Absent means "assume every secret is present", which is
   * right for a host with no vault configured.
   */
  parkForMissingSecrets?: (input: {
    zoneId: string;
    displayName: string;
    stagedDir: string;
    /** The task that is building this zone, so the approval can resume it. */
    taskId: string;
  }) => Promise<{ requiresOwner: boolean; approvalId?: string; reason: string }>;
}

export interface FoundryResult {
  ok: boolean;
  zoneId?: string;
  reason?: string;
  rounds: number;
  /**
   * Set when the registration is parked on an approval request. The build is not
   * a failure: the package is staged and an owner decision finishes it, so the
   * caller must not treat this like a failed round.
   */
  pendingApprovalId?: string;
}

const SCAFFOLD_BY_KIND: Record<string, string> = {
  FOUNDRY_WISH: 'tpl-local-cli',
  FOUNDRY_IMPORT_REPO: 'tpl-local-http',
};

export class FoundryOrchestrator {
  constructor(private readonly deps: FoundryDeps) {}

  async runWish(task: {
    taskId: string;
    title: string;
    zoneSlug: string;
    wishText: string;
    kind: string;
    repoUrl?: string;
  }): Promise<FoundryResult> {
    // The slug becomes a directory name and half a zone id, so it is checked
    // before it touches the filesystem.
    if (!isSafeSlug(task.zoneSlug)) {
      return { ok: false, reason: `unsafe zone slug: ${task.zoneSlug}`, rounds: 0 };
    }

    const workspaceRoot = path.join(
      this.deps.dataDir,
      'zones-workspaces',
      'zone.foundry',
      'tasks',
      task.taskId,
    );
    const zoneDir = safeJoin(workspaceRoot, task.zoneSlug);
    if (!zoneDir) {
      return { ok: false, reason: 'resolved zone directory escapes the workspace', rounds: 0 };
    }

    try {
      /*
       * ---- 0. prior art, before a single file is written ------------------
       *
       * This path never looked. A wish that already has three maintained implementations
       * was authored from scratch every time, and a copyleft match was wrapped without the
       * owner ever being asked.
       */
      let priorArt = '';
      if (task.kind === 'FOUNDRY_WISH' && this.deps.scoutForWish) {
        this.pulse(task.taskId, 'scouting prior art');
        const scouted = await this.deps
          .scoutForWish(task.wishText)
          .catch(() => ({ ok: false, candidates: [], recommendation: 'self-build' as const, reason: 'scout failed' }));
        this.pulse(task.taskId, `scout: ${scouted.reason}`);
        if (scouted.recommendation === 'needs-owner-approval') {
          return { ok: false, reason: `prior art needs approval: ${scouted.reason}`, rounds: 0 };
        }
        if (scouted.recommendation === 'import' && scouted.candidates.length > 0) {
          // Handed to the author as prior art rather than cloned: the author decides how
          // much of it to reuse, and a shallow read keeps the round's deadline intact.
          /*
           * Only permissive candidates qualify.
           *
           * The scout continues past a copyleft rank 1 to a usable rank 2, and this slice
           * used to carry all three regardless — which put GPL code in front of the author
           * as reference material after the very check that was meant to keep it out. A
           * non-permissive candidate is named in the scout reason instead, never quoted.
           */
          priorArt = scouted.candidates
            .filter((c) => c.licenseClass === 'permissive')
            .slice(0, 3)
            .map(
              (c) =>
                `- ${c.fullName} (${c.license ?? 'no licence'}, fit ${c.fit.toFixed(2)}): ` +
                `${c.description} ${c.htmlUrl}`,
            )
            .join('\n');
        }
      }

      // ---- 1. scaffold ---------------------------------------------------
      const template = SCAFFOLD_BY_KIND[task.kind] ?? 'tpl-local-cli';
      await this.copyScaffold(template, zoneDir);
      this.pulse(task.taskId, `scaffold ${template} in place`);

      // ---- 2. optional upstream clone -----------------------------------
      let upstream: PromptTask['upstream'];
      if (task.kind === 'FOUNDRY_IMPORT_REPO' && task.repoUrl && this.deps.cloneUpstream) {
        const upstreamDir = path.join(workspaceRoot, 'upstream-repo');
        this.pulse(task.taskId, 'cloning upstream repository');
        try {
          /*
           * The requested branch is part of the request.
           *
           * `branch` was stored on the task and never passed down, so the shallow
           * clone landed on the upstream default and the build used a revision the
           * owner did not pick. `cloneUpstream` gained an optional third argument.
           */
          const requestedBranch = String(
            (task as { branch?: unknown }).branch ?? '',
          ).trim();
          const cloned = await this.deps.cloneUpstream(
            task.repoUrl,
            upstreamDir,
            requestedBranch.length > 0 ? requestedBranch : undefined,
          );
          upstream = cloned;
          this.pulse(task.taskId, `upstream at ${cloned.commitSha.slice(0, 8)}`);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          // A failed clone is fatal: importing nothing while claiming to build is
          // worse than reporting the clone error.
          return { ok: false, reason: `upstream clone failed: ${detail}`, rounds: 0 };
        }
      }

      /*
       * One deadline for the whole build.
       *
       * The author phase and the smoke phase each received the full configured
       * timeout, so a build could occupy twice the budget the spec allows. The
       * deadline is computed once here and every later phase draws from it.
       */
      const buildBudgetMs = this.deps.roundTimeoutMs;
      const buildDeadlineAt = Date.now() + buildBudgetMs;
      const remainingMs = (): number => Math.max(1_000, buildDeadlineAt - Date.now());

      const hostTools = this.deps.probeHostTools ? await this.deps.probeHostTools() : [];
      const promptTask: PromptTask = {
        title: task.title,
        wishText: task.wishText,
        zoneSlug: task.zoneSlug,
        zoneDir,
        kind: task.kind,
        ...(upstream ? { upstream } : {}),
        ...(hostTools.length > 0 ? { hostTools } : {}),
        ...(priorArt.length > 0 ? { priorArt } : {}),
      };

      // ---- 3..4. author -> validate -> smoke, bounded --------------------
      let lastReason = 'not attempted';

      for (let round = 1; round <= this.deps.maxSmokeRounds; round++) {
        this.pulse(
          task.taskId,
          round === 1
            ? `round ${round}/${this.deps.maxSmokeRounds}: authoring`
            : `round ${round}/${this.deps.maxSmokeRounds}: repairing`,
        );

        const prompt =
          round === 1 ? authoringPrompt(promptTask) : retryPrompt(promptTask, round, lastReason);

        const authored = await this.deps.author.runRound({
          taskId: task.taskId,
          workdir: zoneDir,
          prompt,
          // Shared deadline: authoring may not spend the smoke phase's budget too.
          timeoutMs: remainingMs(),
        });
        if (!authored.ok) {
          lastReason = `author: ${authored.reason}`;
          continue;
        }

        const validation = await validateZonePackage(zoneDir);
        if (!validation.ok) {
          lastReason = `validate: ${JSON.stringify(validation.errors).slice(0, 600)}`;
          continue;
        }

        // Hard assertion: at least one runnable tool with a real bin.
        const toolsCheck = await validateToolsMap(zoneDir);
        if (!toolsCheck.ok) {
          lastReason = `tools.map: ${toolsCheck.errors.join('; ')}`;
          continue;
        }

        // Real smoke test: static validation cannot see a broken interpreter path.
        const firstTool = toolsCheck.tools[0]!;
        const smoke = await smokeTestTool({
          zoneDir,
          tool: firstTool,
          // Whatever the author phase left. A build that already used its budget
          // gets the 1s floor and fails honestly instead of doubling the total.
          timeoutMs: remainingMs(),
          run: runProcessWithTimeout,
        });
        if (!smoke.ok) {
          lastReason = [
            `smoke ${firstTool.name}: ${smoke.reason ?? 'failed'}`,
            `exit=${String(smoke.exitCode)}`,
            `stdout=${smoke.stdout.slice(-400)}`,
            `stderr=${smoke.stderr.slice(-400)}`,
          ].join(' | ');
          continue;
        }

        this.pulse(
          task.taskId,
          `smoke passed: ${firstTool.name} printed ${String(smoke.stdout.length)} bytes`,
        );

        // ---- 5. publish ------------------------------------------------
        const published = await this.publishZone(task.zoneSlug, zoneDir, task.title, task.taskId, round);
        if (!published.ok) {
          // A parked registration is not a failed round: the caller keeps the task
          // waiting on the approval instead of feeding it to the heal ladder.
          if (published.pendingApprovalId) {
            return {
              ok: false,
              reason: published.reason,
              rounds: round,
              pendingApprovalId: published.pendingApprovalId,
            };
          }
          return { ok: false, reason: published.reason, rounds: round };
        }
        return {
          ok: true,
          zoneId: published.zoneId,
          rounds: round,
          ...(published.pendingApprovalId
            ? { pendingApprovalId: published.pendingApprovalId }
            : {}),
        };
      }

      return {
        ok: false,
        reason: `exhausted ${String(this.deps.maxSmokeRounds)} rounds; last error: ${lastReason}`,
        rounds: this.deps.maxSmokeRounds,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: this.deps.scrubber.scrub(reason), rounds: 0 };
    }
  }

  // ---- steps -------------------------------------------------------------

  private async copyScaffold(template: string, zoneDir: string): Promise<void> {
    const scaffoldRoot = path.join(path.dirname(this.deps.dataDir), 'zone-scaffolds');
    const src = safeJoin(scaffoldRoot, template);
    if (!src) throw new Error(`resolved scaffold path escapes its root: ${template}`);

    const exists = await fs
      .stat(src)
      .then(() => true)
      .catch(() => false);
    if (!exists) throw new Error(`scaffold template missing: ${template}`);

    await fs.mkdir(zoneDir, { recursive: true });
    // Recursive copy: templates ship nested adapters/ directories.
    await fs.cp(src, zoneDir, { recursive: true, force: true });

    // Templates use `*.template.<ext>`; strip the marker on the way in.
    await this.stripTemplateSuffix(zoneDir);
  }

  /** Renames `X.template.ext` to `X.ext` at the zone root and one level down. */
  private async stripTemplateSuffix(zoneDir: string): Promise<void> {
    const adaptersDir = safeJoin(zoneDir, 'adapters');
    const dirs = adaptersDir ? [zoneDir, adaptersDir] : [zoneDir];

    for (const dir of dirs) {
      const entries = await fs.readdir(dir).catch(() => [] as string[]);
      for (const entry of entries) {
        if (!entry.includes('.template.')) continue;
        const next = entry.replace(/\.template\.(?=[a-z0-9]+$)/i, '.');
        await fs.rename(path.join(dir, entry), path.join(dir, next)).catch(() => undefined);
      }
    }
  }

  /**
   * Copies the authored package into data/zones, registers it, and connects it to
   * the causal graph — with a grid slot that cannot collide.
   */
  /**
   * Publishes a staged zone package.
   *
   * Public because an approval decided later has to finish what the build started:
   * the package is already staged, so re-running the whole foundry round would
   * call pi again and raise a second approval for the same zone. The approval path
   * calls this directly and skips the rebuild.
   */
  async publishZone(
    zoneSlug: string,
    zoneDir: string,
    title: string,
    taskId: string,
    round?: number,
  ): Promise<{ ok: boolean; zoneId?: string; reason?: string; pendingApprovalId?: string }> {
    const zoneId = `zone-ext-${zoneSlug}`;
    const zonesRoot = path.join(this.deps.dataDir, 'zones');
    const target = safeJoin(zonesRoot, zoneId);
    if (!target) {
      return { ok: false, reason: 'resolved publish path escapes the zones root' };
    }

    /*
     * The admission gate runs before any slot allocation or file copy:
     * allocating a slot for a zone that may be rejected would leave a hole in
     * the grid, and copying the package would put it where the runtime could
     * already load it.
     */
    if (this.deps.gateZoneRegister) {
      const gate = await this.deps.gateZoneRegister({
        zoneId,
        displayName: title,
        stagedDir: zoneDir,
        taskId,
      });
      if (gate.requiresApproval) {
        this.pulse('', `new zone ${zoneId} parked for approval ${gate.approvalId ?? '?'}`);
        return {
          ok: false,
          reason:
            gate.approvalId !== undefined
              ? `package staged; waiting for approval ${gate.approvalId}`
              : gate.reason,
          ...(gate.approvalId !== undefined ? { pendingApprovalId: gate.approvalId } : {}),
        };
      }
    }

    /*
     * Spec §7.2 step 4: a zone that needs an owner credential parks until the
     * vault has it. Runs before any slot allocation or file copy, for the same
     * reason the admission gate does; the manifest is read from the staged
     * package, where the author wrote it.
     */
    if (this.deps.parkForMissingSecrets) {
      const park = await this.deps.parkForMissingSecrets({
        zoneId,
        displayName: title,
        stagedDir: zoneDir,
        taskId,
      });
      if (park.requiresOwner) {
        this.pulse('', `new zone ${zoneId} waits for vault secrets: ${park.reason}`);
        return {
          ok: false,
          reason: park.approvalId
            ? `package staged; waiting for vault secrets (approval ${park.approvalId})`
            : `waiting for vault secrets: ${park.reason}`,
          ...(park.approvalId ? { pendingApprovalId: park.approvalId } : {}),
        };
      }
    }

    const occupied = await listOccupiedSlots(this.deps.pool);
    const slot = allocateSlot(zoneId, occupied);
    if (!slot) {
      return { ok: false, reason: 'south avenue is full; no free grid slot for a new zone' };
    }

    // Repair any pre-existing collision before placing a new building, so the town
    // never renders two zones on one cell.
    const moves = resolveCollisions(occupied);
    for (const move of moves) {
      await relocateZone(this.deps.pool, move.zoneId, move.to.x, move.to.z);
    }
    if (moves.length > 0) {
      this.pulse('', `relocated ${String(moves.length)} colliding zone(s)`);
    }

    /*
     * Install by atomic swap, never by delete-then-copy.
     *
     * The old code removed `target` first and copied second: a failure mid-copy left
     * the live zone directory missing and the previous working version unrecoverable.
     * The staged copy is verified before it replaces anything, and the rename chain
     * always leaves one complete directory at `target`.
     */
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const staging = `${target}.staging-${stamp}`;
    const previous = `${target}.old-${stamp}`;
    await fs.rm(staging, { recursive: true, force: true });
    await fs.cp(zoneDir, staging, { recursive: true, force: true });

    // Verify the staged copy before it can replace the live one.
    const stagedManifestRaw = await fs
      .readFile(path.join(staging, 'zone.manifest.json'), 'utf8')
      .catch(() => '');
    if (stagedManifestRaw.length === 0) {
      await fs.rm(staging, { recursive: true, force: true });
      return { ok: false, reason: 'staged package has no readable zone.manifest.json; the live zone was left untouched' };
    }
    try {
      JSON.parse(stagedManifestRaw);
    } catch {
      await fs.rm(staging, { recursive: true, force: true });
      return { ok: false, reason: 'staged package has an unparsable zone.manifest.json; the live zone was left untouched' };
    }

    let hadPrevious = true;
    try {
      await fs.rename(target, previous);
    } catch {
      // Nothing to replace on a first publish.
      hadPrevious = false;
    }
    try {
      await fs.rename(staging, target);
    } catch (swapErr) {
      // Put the old directory back before reporting: a failed swap must not leave
      // the zone missing.
      if (hadPrevious) {
        await fs.rename(previous, target).catch(() => undefined);
      }
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      return {
        ok: false,
        reason:
          'could not move the staged package into place: ' +
          (swapErr instanceof Error ? swapErr.message : 'unknown') +
          '; the previous version was restored',
      };
    }
    if (hadPrevious) {
      // Only after the new tree is in place is the old one safe to drop.
      await fs.rm(previous, { recursive: true, force: true }).catch(() => undefined);
    }

    const manifestRaw = await fs.readFile(path.join(target, 'zone.manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
    const uiRaw = await fs
      .readFile(path.join(target, 'zone.ui.schema.json'), 'utf8')
      .catch(() => '{}');

    /*
     * Register the zone, retrying on a grid collision.
     *
     * `zones(grid_x, grid_z)` is unique so two buildings can never share a cell.
     * The allocator reads occupied slots first, but between that read and this
     * write another build can claim the same cell — the insert then fails with
     * 23505. Retrying with the next free slot is the difference between "the
     * avenue was briefly contended" and "the whole build is lost".
     */
    let placed = false;
    let attemptX = slot.x;
    let attemptZ = slot.z;
    const zoneInput = {
      zoneId,
      displayName:
        typeof manifest['display_name'] === 'string' ? manifest['display_name'] : title,
      category: typeof manifest['category'] === 'string' ? manifest['category'] : 'MUNICIPAL',
      adapterType:
        typeof manifest['adapter_type'] === 'string'
          ? manifest['adapter_type']
          // `LOCAL_CLI` is not in the adapter enum; a manifest that omits the
          // field used to register a zone no reader recognises.
          : 'LOCAL_CLI_PTY',
      lifecycleMode:
        typeof manifest['lifecycle_mode'] === 'string'
          ? manifest['lifecycle_mode']
          : 'WARM_STANDBY',
      runtimeStatus: 'ONLINE',
      maxActionSlots:
        typeof manifest['max_action_slots'] === 'number' ? manifest['max_action_slots'] : 2,
      // Overwritten on every attempt below; kept consistent with the first allocation
      // rather than pointing at whatever the allocator saw before the retries.
      gridX: attemptX,
      gridZ: attemptZ,
      manifestJson: manifestRaw,
      uiSchemaJson: uiRaw,
    };

    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        await upsertZone(this.deps.pool, { ...zoneInput, gridX: attemptX, gridZ: attemptZ });
        placed = true;
        break;
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code !== '23505') throw err;
        // Re-read occupancy: someone else took the cell after our first read.
        const fresh = await listOccupiedSlots(this.deps.pool);
        const next = allocateSlot(zoneId, fresh);
        if (!next) {
          return { ok: false, reason: 'south avenue is full; no free grid slot for a new zone' };
        }
        attemptX = next.x;
        attemptZ = next.z;
        this.pulse('', `grid cell taken, retrying at (${String(attemptX)},${String(attemptZ)})`);
      }
    }
    if (!placed) {
      return { ok: false, reason: 'could not place the zone after 40 grid retries' };
    }

    // Register in the causal graph so the new zone is reachable from the foundry.
    // These two were `catch(() => undefined)`, which hid a column-name bug for as
    // long as it existed: every created zone was quietly left unlinked. A graph
    // failure must not fail the creation, but it must be visible.
    try {
      await registerNexusNode(this.deps.pool, zoneId, title);
      await linkFoundryEdge(this.deps.pool, zoneId);
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_WARNING', {
        reason:
          'foundry graph link failed for ' +
          zoneId +
          ': ' +
          (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }

    // The scene listens for `payload.zone` (a full TownZone) and ignores a flat
    // payload, so a newly created zone never appeared until the page reloaded.
    // Read the row back — the insert normalises several fields — and send it.
    const zoneRow = await this.deps.pool
      .query('SELECT * FROM zones WHERE zone_id = $1', [zoneId])
      .then((r) => r.rows[0] ?? null)
      .catch(() => null);

    /*
     * The coordinates that actually landed, not the ones that lost the race.
     *
     * `slot.x/slot.z` came from the allocator's first read. When a concurrent build took
     * that cell, the retry wrote `attemptX/attemptZ` and the frame still carried the old
     * pair — so every consumer placed the building on top of the other one until a reload.
     */
    const landedX = Number(zoneRow?.['grid_x'] ?? attemptX);
    const landedZ = Number(zoneRow?.['grid_z'] ?? attemptZ);
    this.deps.wsHub.publishVisual('ZONE_REGISTERED', {
      zoneId,
      displayName: title,
      gridX: landedX,
      gridZ: landedZ,
      reusedSlot: slot.reused,
      ...(zoneRow ? { zone: zoneRow } : {}),
    });

    await syncFoundryZoneOutcome(this.deps.pool, this.deps.wsHub, {
      taskId,
      zoneId,
      title,
      success: true,
      ...(round !== undefined ? { rounds: round } : {}),
      report: {
        kind: 'LIVE_BUILD',
        status: 'READY',
        rounds: round ?? null,
        zoneId,
        taskId,
        title,
        smokePassed: true,
      },
    });
    return { ok: true, zoneId };
  }

  private pulse(taskId: string, text: string): void {
    this.deps.wsHub.publishVisual('ZONE_PROGRESS_UPDATED', {
      zoneId: 'zone.foundry',
      taskId,
      stageText: text,
    });
    /*
     * The foundry zone declares `{lane: 'CODE_FLOW'}` and nothing ever emitted a
     * line on it, so the console's code lane stayed empty while the foundry was
     * writing files. This is a progress line, not the code: it is scrubbed by
     * the hub like every other pulse, and it names the phase rather than the
     * content.
     */
    this.deps.wsHub.pushCyberPulse({
      kind: 'MATRIX',
      data: {
        lane: 'CODE_FLOW',
        level: 'INFO',
        text: this.deps.scrubber.scrub(`[foundry ${taskId.slice(0, 8)}] ${text}`).slice(0, 240),
      },
    });
  }
}
