import {
  createDbPool,
  ensureActiveHalfvecIndexes,
  runMigrations,
} from '@ai-town/kernel-core';
import { ingestExperienceCandidate, seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { buildTownApp } from './app.js';
import { createTownServerContext } from './context.js';
import { reportCredentialPermissions } from './services/credential-permissions.js';
import { probeHostTools } from './services/host-tools.js';
import { TaskExecutor } from './services/task-executor.js';
import { AgentToolDispatcher } from './services/agent-tool-dispatcher.js';
import { EventDispatcher } from './services/event-dispatcher.js';
import { bootTelegramFromTown } from './services/telegram-intake.js';
import { decideApprovalTx } from './services/approval-decision.js';
import { approvalDeps } from './services/approval-deps.js';
import { runBootRecovery } from './services/boot-recovery.js';
import { createHumanAssistNotifier } from './services/human-assist.js';
import { createSecretParkGate, createZoneRegisterGate } from './services/foundry-approvals.js';
import { readEmergencyStop } from './services/emergency-stop.js';
import { installShutdownHandlers } from './services/shutdown-hooks.js';
import { drainEventBatch } from './services/event-drain.js';
import { ReviewerRunner } from './services/reviewer-runner.js';
import { runScheduledWake } from './services/schedule-wake.js';
import { KERNEL_TOOL_DEFINITIONS } from './services/kernel-tools.js';
import { createChatToolEntryPoints } from './services/chat-tool-wiring.js';
import { createReviewerGateway } from './services/reviewer-gateway.js';
import { createPatrolToolRunner } from './services/patrol-tools.js';
import { promoteHorizonForClosedTask } from './services/scout-brief.js';
import { buildWorldDigest } from './services/world-digest.js';
import { FoundryOrchestrator } from './services/foundry-orchestrator.js';
import { scoutForWish } from './services/foundry-scout.js';
import { FoundryAuthor } from './services/foundry-author.js';
import { cloneUpstreamRepo } from './services/foundry-clone.js';
import { loadPiRpcClient } from './services/pi-rpc-client.js';
import { SkillHuntScheduler } from './services/skill-hunt-scheduler.js';
import { createFeedReader } from './services/skill-feed-reader.js';
import { discoverSkillCandidates } from './services/skill-discovery.js';
import { ScheduleTicker } from './services/schedule-ticker.js';
import { installPulseSchedules } from './services/pulse-reseed.js';
import { observeDispatch } from './services/nexus-traffic.js';
import { createMaintenanceTicker } from './services/ticker-assembly.js';
import { eventQueueDispatch } from './services/workflow-runner.js';
import { DepotNotifier } from './services/depot-notifier.js';
import { ApprovalNotifier } from './services/approval-notifier.js';
import { contextLimitFor } from './services/task-executor-repo.js';
import { ensureZoneHttpAwake, stageDepotInputsForTask } from './services/zone-runtime-bridge.js';
import { createZoneRuntimeBridge } from './services/zone-secrets.js';

export * from './app.js';
export * from './auth-hook.js';
export * from './context.js';
export * from './ws/town-hub.js';

async function main(): Promise<void> {
  // Paths resolve from cwd so a clone anywhere runs; the migrations default
  // lives beside migrate.ts, so only an operator override is passed through.
  dotenv.config({ path: path.resolve(process.env['TOWN_ENV_FILE'] ?? '.env') });
  const pool = createDbPool();
  const migrationsDir = process.env['TOWN_MIGRATIONS_DIR'] ? path.resolve(process.env['TOWN_MIGRATIONS_DIR']) : undefined;
  await runMigrations(pool, migrationsDir);

  const ctx = await createTownServerContext({
    pool,
    startInternalProxy: true,
    internalProxyPort: Number(process.env['TOWN_INTERNAL_PROXY_PORT'] ?? 18701),
  });
  reportCredentialPermissions(ctx); // Wrong vault/env mode is reported, never blocking.

  await seedMunicipalTown(pool, ctx.configStore);

  /*
   * Vector search needs an expression index that the base migration cannot
   * declare, because the dimension is unknown until an embedding model exists.
   * `ensureActiveHalfvecIndexes` was written for this and only ever called from
   * a test, so a configured embedding model still meant full-table scans.
   *
   * Dimension source: `embedding.active_dimension` when set, otherwise the
   * largest enabled EMBEDDING model's declared `embedding_dim`.
   */
  let activeEmbeddingDim: number | null = null;
  try {
    const configured = await ctx.configStore.getValue('embedding.active_dimension').catch(() => null);
    if (typeof configured === 'number' && Number.isInteger(configured)) {
      activeEmbeddingDim = configured;
    } else {
      const res = await pool.query<{ dim: string | number | null }>(
        "SELECT MAX(embedding_dim) AS dim FROM api_models WHERE enabled = TRUE AND model_kind = 'EMBEDDING' AND embedding_dim BETWEEN 256 AND 4000",
      );
      const dim = Number(res.rows[0]?.dim ?? 0);
      activeEmbeddingDim = dim >= 256 ? dim : null;
    }
    if (activeEmbeddingDim !== null) {
      await ensureActiveHalfvecIndexes(pool, activeEmbeddingDim);
    }
  } catch (err) {
    activeEmbeddingDim = null;
    ctx.wsHub.publishAlert('TOAST_WARNING', {
      reason:
        'halfvec index setup failed, retrieval stays trigram-only: ' +
        (err instanceof Error ? err.message : String(err)).slice(0, 200),
    });
  }

  // pi is installed into the foundry runtime sandbox, not the repo deps.
  const foundryPiCliPath = path.join(
    ctx.dataDir,
    'zones',
    'zone.foundry',
    'runtime',
    'node_modules',
    '@earendil-works',
    'pi-coding-agent',
    'dist',
    'cli.js',
  );

  // Owned by the context: the foundry routes need it, the executor no longer does.
  const scoutToken = process.env['GITHUB_SCOUT_TOKEN'];
  const foundryOrchestrator = new FoundryOrchestrator({
    pool,
    wsHub: ctx.wsHub,
    scrubber: ctx.scrubber,
    dataDir: ctx.dataDir,
    // Host binaries the prompt may rely on, so "wrap jq" is told jq exists.
    probeHostTools: async () => probeHostTools(),
    // Prior art for a wish: read-only, 6s budget. An unset token sends no header at all.
    scoutForWish: (wishText: string) => scoutForWish({ wishText, ...(scoutToken ? { token: scoutToken } : {}) }),
    /**
     * Spec §1.3: a new zone registration is an approval in the two guarded
     * modes. The mode is read per publish, so switching it in the console
     * applies to the next build without a restart.
     */
    gateZoneRegister: createZoneRegisterGate(ctx, pool),
    /*
     * Spec §7.2 step 4: a manifest that names secrets the vault lacks parks the
     * build. Both gates live in `./services/foundry-approvals`.
     */
    parkForMissingSecrets: createSecretParkGate(ctx, pool),
    author: new FoundryAuthor({
      piCliPath: foundryPiCliPath,
      agentDir: path.join(ctx.dataDir, 'zones', 'zone.foundry', 'runtime', '.pi-agent'),
      // The registry keys tokens by task/zone/agent and mints a short-lived raw
      // token; the child only ever sees this value, never the vault master key.
      issueProxyToken: (taskId: string) =>
        ctx.proxyTokenRegistry.issueToken({
          taskId,
          zoneId: 'zone.foundry',
          agentId: 'foundry-architect',
          isSystemOverhead: false,
        }),
      // The child talks only to the local blind-fill proxy; it never sees the
      // upstream endpoint or the real key.
      proxyBaseUrl:
        'http://127.0.0.1:' +
        String(Number(process.env['TOWN_INTERNAL_PROXY_PORT'] ?? 18701)) +
        '/internal/llm-proxy/v1',
      modelIds: ['town-workhorse'],
      /** Spec 7.2.1: the SCOUT search may need a configurable proxy/mirror. */
      getNetworkProxy: () =>
        ctx.configStore
          .getValue('network.proxy_url')
          .then((v) => (typeof v === 'string' && v ? v : null))
          .catch(() => null),
      loadClient: async () => {
        const mod = await loadPiRpcClient(foundryPiCliPath);
        return mod.RpcClient;
      },
    }),
    /**
     * Real `git clone` for import-repo tasks. Without it the task scaffolded a
     * blank template and told the agent to import a repo that was never fetched.
     */
    cloneUpstream: async (repoUrl: string, targetDir: string, branch?: string) => {
      const proxy = await ctx.configStore.getValue('network.proxy_url').catch(() => null);
      /*
       * The branch has to reach git (F19).
       *
       * The orchestrator has passed it as a third argument since the port gained one,
       * but this closure declared only two parameters, so the value was silently
       * dropped and `git clone` landed on the upstream default — the build then used a
       * revision the owner never picked.
       */
      return cloneUpstreamRepo({
        repoUrl,
        targetDir,
        ...(branch === undefined || branch.length === 0 ? {} : { branch }),
        timeoutMs: 120_000,
        ...(typeof proxy === 'string' && proxy ? { proxyUrl: proxy } : {}),
      });
    },
    maxSmokeRounds: 5,
    roundTimeoutMs: 300_000,
  });

  (ctx as { foundryOrchestrator?: unknown }).foundryOrchestrator = foundryOrchestrator;

  // Tool execution and per-agent abort control. The dispatcher holds no SQL:
  // each tool call goes through a typed repository function.
  const activeAbortControllers = new Map<string, AbortController>();
  // The abort route runs in the HTTP layer and the controllers live here, so the
  // context carries the cancel entry point rather than a second registry.
  ctx.abortAgent = (agentId: string) => {
    const controller = activeAbortControllers.get(agentId);
    if (!controller) return false;
    controller.abort();
    return true;
  };

  const dispatcher = new AgentToolDispatcher({
    pool,
    scrubber: ctx.scrubber,
    dataDir: ctx.dataDir,
    gateway: ctx.gateway,
    depot: ctx.depot,
    supervisor: ctx.supervisor,
    // Zone tools that declare `allowed_secret_aliases` get them injected; the
    // vault's own per-zone allow-list is the second check.
    vaultSecrets: ctx.vaultSecrets,
    // A reserve grant requires the inspection receipt a supervisor signs; the
    // dispatcher verifies it with this same secret.
    hmacSecret: ctx.hmacSecret,
    // Spec 4.1: the causal graph learns from real traffic, not just seeded edges.
    observeFlow: ({ agentId, targetZoneId, taskId }) =>
      observeDispatch({ pool, nexus: ctx.nexus, wsHub: ctx.wsHub }, { agentId, toZoneId: targetZoneId, taskId }),
    workspaceRoot: path.join(ctx.dataDir, 'zones-workspaces'),
    /** Read per call so a config edit applies on the next tool call, not the next restart. */
    getOwnerTimezone: () =>
      ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
    /** Only shapes the refusal text; the delete gate blocks in every mode. */
    getAutonomyMode: () =>
      ctx.configStore.getValue('global.autonomy_mode').catch(() => 'FULL_OPEN_SANDBOX'),
    /** A grant draws from the pool, so the pool must exist before it can be drawn. */
    reservePool: (ownerTimezone: string) =>
      ctx.quotaLedger.ensureReservePool({ ownerTimezone }),
    /*
     * Zone CLI tools run under bwrap: writes are confined to the task workspace
     * and `/depot_in` is the only read-only input mount. The host is checked for
     * bwrap by the host doctor; when it is missing the flag stays false rather
     * than every tool call failing on a missing binary.
     */
    bwrapEnabled: process.platform !== 'win32' && fs.existsSync('/usr/bin/bwrap'),
    stageDepotInputs: (taskId, targetDir) =>
      stageDepotInputsForTask({ pool, depot: ctx.depot, taskId, targetDir }),
    /** Wakes a LOCAL_HTTP_SERVICE zone and talks to its loopback port. */
    zoneRuntime: createZoneRuntimeBridge({
      pool,
      vaultSecrets: ctx.vaultSecrets,
      wakeZone: (i) => ensureZoneHttpAwake({ supervisor: ctx.supervisor, dataDir: ctx.dataDir,
        workspaceRoot: path.join(ctx.dataDir, 'zones-workspaces'), ...i }),
      invokeHttp: (zoneId, method, httpPath, payload) =>
        ctx.supervisor.invokeLocalHttpTool(zoneId, method as 'GET', httpPath, payload),
    }),
    /** A task created through `dispatch_task` is inert until its event lands. */
    announceTask: async ({ taskId, agentId, zoneId }) => {
      await ctx.eventQueue.enqueueEvent(pool, {
        eventType: 'TASK_DISPATCH',
        ...(agentId ? { targetAgentId: agentId } : {}),
        priority: 100,
        payload: { taskId, zoneId },
      });
    },
    /** Spec §8.3 #8: the approval row and the device push belong together. */
    notifyHumanAssist: createHumanAssistNotifier({
      pool,
      pushApprovalToEdgeDevices: (input) => ctx.wsHub.pushApprovalToEdgeDevices(input as never),
    }),
    municipal: {
      pool,
      sanitizer: ctx.sanitizer,
      skillScanner: ctx.skillScanner,
      nexus: ctx.nexus,
      modelRouter: ctx.modelRouter,
      gateway: ctx.gateway,
      hmacSecret: ctx.hmacSecret,
      embedText: ctx.embedQuery,
      ownerTimezone: String(
        await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
      ),
      scrubber: ctx.scrubber,
      patchConfig: (key: string, value: unknown, updatedBy: string) =>
        ctx.configStore.patchConfig(key, value, updatedBy),
      // A foundry wish is a task for the architect, filed exactly as the REST
      // route files it: same zone, same reviewer, same priority and budget, and
      // the dispatch event the queue expects. Reusing `insertTask` here would
      // drop the reviewer and the token ceiling.
      enqueueFoundryTask: async ({ kind, title, objectiveSpec }) => {
        const inserted = await pool.query<{ task_id: string }>(
          "INSERT INTO tasks (target_zone_id, assigned_agent_id, reviewer_agent_id, title, objective_spec, priority, status, virtual_token_limit) VALUES ('zone.foundry', 'foundry-architect', 'mayor', $1, $2::jsonb, 60, 'QUEUED', 500000) RETURNING task_id",
          [title, JSON.stringify(objectiveSpec)],
        );
        const taskId = inserted.rows[0]!.task_id;
        await ctx.eventQueue.enqueueEvent(pool, {
          eventType: 'TASK_DISPATCH',
          targetAgentId: 'foundry-architect',
          priority: 60,
          payload: { taskId, targetZoneId: 'zone.foundry', kind },
        });
        return taskId;
      },
    },
  });

  // Widget-button invocation: no real employee, per-call workspace, no history write.
  ctx.invokeZoneTool = async ({ zoneId, toolName, args }) => {
    const result = await dispatcher.execute({
      toolName,
      args,
      agent: { agentId: 'owner', role: 'MAYOR', zoneId, taskId: 'console' },
    });
    return { content: result.content, productive: result.productive };
  };

  const chatTools = createChatToolEntryPoints(
    { pool, execute: (input) => dispatcher.execute(input) },
    KERNEL_TOOL_DEFINITIONS,
  );
  ctx.chatToolDefinitions = chatTools.definitions;
  ctx.runChatTool = chatTools.run;

  // A saved bridge starts with the server; a failed start is a warning, not a crash.
  void ctx.homeAssistant
    .readConfig()
    .then(async (config) => {
      if (config.enabled && config.url) await ctx.homeAssistant.start(config);
    })
    .catch((err: unknown) => {
      ctx.wsHub.publishAlert('TOAST_WARNING', {
        reason: `Home Assistant 桥未启动：${err instanceof Error ? err.message : String(err)}`,
      });
    });

  const taskExecutor = new TaskExecutor({
    pool,
    dispatcher,
    gateway: ctx.gateway,
    foundry: foundryOrchestrator,
    modelRouter: ctx.modelRouter,
    factExtractor: ctx.factExtractor,
    selfHealing: ctx.selfHealing as { heal(taskId: string): Promise<unknown> },
    wsHub: ctx.wsHub,
    eventQueue: ctx.eventQueue,
    scrubber: ctx.scrubber,
    /*
     * The executor loop calls this synchronously on every hop, so it reads the
     * mirrored boolean. The mirror is refreshed from `system_configs` on boot and by
     * the stop/resume routes, so a restart no longer clears a stop.
     */
    isEmergencyStopped: () => ctx.emergencyStopped,
    activeAbortControllers,
    memorySearch: ctx.memorySearch,
    embedQuery: ctx.embedQuery,
    activeEmbeddingDim,
    contextLimitFor: (agentId: string) => contextLimitFor(pool, agentId),
    ownerTimezone: String(
      await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
    ),
    dataDir: ctx.dataDir,
    /**
     * Slot 6's ambient card (spec §3.3/§3.4). A builder, not a string: the town
     * changes between hops, and a long task must not carry hour-old busyness.
     */
    worldDigest: async () =>
      buildWorldDigest({
        pool,
        ownerTimezone: String(
          await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
        ),
      }),
  });


  // skill_hub: the 12-hour hunt now reads real sources.
  //
  //   1. the local inbox  data/skills-arsenal/inbox/*.md
  //   2. remote feeds listed in  skill_hub.feed_urls
  //
  // Every candidate still passes the security scanner before it is indexed, so a
  // poisoned markdown file cannot reach an agent.
  const skillInboxDir = path.join(ctx.dataDir, 'skills-arsenal', 'inbox');
  fs.mkdirSync(skillInboxDir, { recursive: true });
  const skillFeedReader = createFeedReader({
    timeoutMs: 15_000,
    onWarning: (detail: string) => {
      ctx.wsHub.publishVisual('SKILL_FEED_WARNING', { detail: detail.slice(0, 200) });
    },
  });
  const skillHunt = new SkillHuntScheduler({
    pool,
    wsHub: ctx.wsHub,
    scanner: ctx.skillScanner,
    cronExpr: String(
      await ctx.configStore.getValue('skill_hub.auto_hunt_cron').catch(() => '0 */12 * * *'),
    ),
    discover: async () => {
      const configured = await ctx.configStore
        .getValue('skill_hub.feed_urls')
        .catch(() => [] as string[]);
      const feedUrls = Array.isArray(configured)
        ? configured.filter((value): value is string => typeof value === 'string')
        : [];
      const candidates = await discoverSkillCandidates({
        inboxDir: skillInboxDir,
        feedUrls,
        readFeed: skillFeedReader,
        timeoutMs: 15_000,
        onWarning: (detail: string) => {
          ctx.wsHub.publishVisual('SKILL_FEED_WARNING', { detail: detail.slice(0, 200) });
        },
      });
      return candidates.map((candidate) => ({
        skillId: candidate.skillId,
        displayName: candidate.displayName,
        domainCategory: candidate.domainCategory,
        briefTriggerDesc: candidate.briefTriggerDesc,
        fullSkillMarkdown: candidate.fullSkillMarkdown,
        ...(candidate.sourceRepoUrl ? { sourceRepoUrl: candidate.sourceRepoUrl } : {}),
        ...(candidate.upstreamCommitSha
          ? { upstreamCommitSha: candidate.upstreamCommitSha }
          : {}),
      }));
    },
  });
  ctx.skillHunt = skillHunt;
  skillHunt.start();

  // Spec 2.4: daily life pulses and AI self-timers are rows in agent_schedules;
  // this ticker is what actually fires them onto the event queue.
  const scheduleTicker = new ScheduleTicker({
    pool,
    wsHub: ctx.wsHub,
    ownerTimezone: String(await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai')),
    tickIntervalMs: 30_000,
  });
  scheduleTicker.start();

  /*
   * Spec 2.4: seed the life pulses, and keep them in step with their baseline.
   *
   * A manager with no live campaign gets none — a pulse for it would spend tokens
   * writing "nothing to report". The module owns the eligibility rule, the ±10m
   * stagger and the re-seed on a config change.
   */
  await installPulseSchedules(ctx.configStore, {
    pool,
    chrono: ctx.chrono,
    readConfig: (k) => ctx.configStore.getValue(k as never),
    report: (m) => console.log('[chrono]', m),
    publish: (frame) => ctx.wsHub.publishVisual('LIFE_PULSES_RESEEDED', frame),
  });

  // Announce every new pending approval to IM + the 3D console.
  const approvalNotifier = new ApprovalNotifier({
    pool,
    imNotifier: ctx.imNotifier,
    wsHub: ctx.wsHub,
    scrubber: ctx.scrubber,
    pollIntervalMs: 15_000,
  });
  approvalNotifier.start();

  // Spec 8.3 #5: a finished product must announce itself to chat, mobile and IM.
  const depotNotifier = new DepotNotifier({
    pool,
    imNotifier: ctx.imNotifier,
    wsHub: ctx.wsHub,
    scrubber: ctx.scrubber,
    pollIntervalMs: 20_000,
  });
  depotNotifier.start();

  const maintenanceTicker = createMaintenanceTicker({
    pool,
    ownerTimezone: String(
      await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
    ),
    imNotifier: ctx.imNotifier,
    wsHub: ctx.wsHub,
    configStore: ctx.configStore,
    gateway: ctx.gateway,
    selfHealing: ctx.selfHealing,
    depot: ctx.depot,
    enqueueDispatch: ({ taskId, agentId, itemId }) =>
      ctx.eventQueue.enqueueEvent(pool, {
        eventType: 'TASK_DISPATCH',
        targetAgentId: agentId,
        priority: 70,
        payload: { taskId, fromLifeErrand: itemId },
      }),
    modelParkQueue: ctx.eventQueue, liveAgentIds: () => new Set(activeAbortControllers.keys()),
    workflowDispatch: eventQueueDispatch(ctx.eventQueue),
  });
  maintenanceTicker.start();

  // Spec 2.3: recover orphaned agents before the queue consumes.
  try {
    const recovery = await ctx.eventQueue.recoverOrphanedTasks(pool);
    if (
      recovery.recoveredAgents.length > 0 ||
      recovery.releasedLeases > 0 ||
      recovery.requeuedProcessingEvents > 0
    ) {
      console.log(
        `[recovery] agents=${recovery.recoveredAgents.length} ` +
          `leases=${recovery.releasedLeases} events=${recovery.requeuedProcessingEvents}`,
      );
      ctx.wsHub.publishAlert('ORPHANS_RECOVERED', {
        agents: recovery.recoveredAgents.length,
        releasedLeases: recovery.releasedLeases,
        requeuedEvents: recovery.requeuedProcessingEvents,
      });
    }
  } catch (err) {
    // A recovery failure must not stop the town: the server still serves, and
    // the next boot tries again.
    console.error('[recovery] orphan recovery failed', err);
  }

  // Closes VERIFY_PENDING with a real INSPECTION probe and HMAC verdict.
  const reviewerRunner = new ReviewerRunner({
    pool,
    hmacSecret: ctx.hmacSecret,
    maxManagerReworks: 3,
    dataDir: ctx.dataDir,
    gateway: createReviewerGateway({ pool, hmacSecret: ctx.hmacSecret, maxManagerReworks: 3 }),
    modelRouter: ctx.modelRouter as never,
    scrubber: ctx.scrubber,
    wsHub: ctx.wsHub as never,
    selfHeal: async (taskId: string) => {
      await ctx.selfHealing.heal(taskId);
    },
    /**
     * Rejection → sanitized card. The port existed on the runner but was never
     * supplied, so every rejection reason was thrown away.
     */
    ingestPlaybook: async (input: {
      zoneId: string;
      whenScenario: string;
      pitfallWarning: string;
      provenSolution: string;
      confidenceScore: number;
    }) =>
      ingestExperienceCandidate(
        ctx.pool,
        ctx.sanitizer,
        {
          scopeZoneId: input.zoneId,
          whenScenario: input.whenScenario,
          pitfallWarning: input.pitfallWarning,
          provenSolution: input.provenSolution,
          confidenceScore: input.confidenceScore,
        },
        { scrubber: ctx.scrubber, embed: ctx.embedQuery },
      ),
    requeueForRework: async ({ taskId, zoneId, agentId }) => {
      await pool.query("UPDATE tasks SET status = 'QUEUED' WHERE task_id = $1", [taskId]);
      await pool.query(
        `UPDATE agents
            SET lifecycle_state = 'DISPATCHED', wait_priority = 100,
                pinned_zone_id = $2, current_zone_id = $2
          WHERE agent_id = $1`,
        [agentId, zoneId],
      );
      await ctx.eventQueue.enqueueEvent(pool, {
        eventType: 'TASK_DISPATCH',
        targetAgentId: agentId,
        priority: 100,
        payload: { taskId, zoneId, fromRework: true },
      });
    },
    /** H1 结单 0 等待晋升 (spec 4.2): closure promotes the staged H2 in place. */
    promoteHorizon: (taskId: string) => promoteHorizonForClosedTask(pool, taskId),
  });

  // Every event type is routed explicitly; unknown types are reported, not dropped.
  const eventDispatcher = new EventDispatcher({
    pool,
    taskExecutor,
    reviewerRunner,
    supervisor: ctx.supervisor as never,
    nexus: ctx.nexus as never,
    wsHub: ctx.wsHub,
    eventQueue: ctx.eventQueue,
    scrubber: ctx.scrubber,
    // Perception triage is the one dispatcher path that needs a model: it judges
    // the urgency of untrusted sensor text. Everything else stays deterministic.
    modelRouter: ctx.modelRouter as never,
    /*
     * The chrono engine owns the no-op streak (F14).
     *
     * A second partial UPDATE in `schedule-wake.ts` doubled the factor on its own
     * while this engine advanced the next run from the same row, so one empty run
     * was counted twice and the two caps disagreed. `recordRunOutcome` is the one
     * function that knows the planned time, the streak and the cap together.
     */
    markScheduleOutcome: async (scheduleId: string, productive: boolean) => {
      const tz = String(
        await ctx.configStore
          .getValue('global.owner_timezone')
          .then((v) => (typeof v === 'string' && v ? v : 'Asia/Shanghai'))
          .catch(() => 'Asia/Shanghai'),
      );
      await ctx.chrono.recordRunOutcome(pool, scheduleId, productive, tz);
      await pool.query(
        `UPDATE schedule_runs SET status = 'COMPLETED' WHERE schedule_run_id = (SELECT schedule_run_id FROM schedule_runs WHERE schedule_id = $1::uuid AND status IN ('PLANNED','STARTED') ORDER BY planned_at DESC LIMIT 1)`,
        [scheduleId],
      ).catch(() => undefined);
    },
    runScheduledWake: async (input) =>
      runScheduledWake(
        {
          pool,
          wsHub: ctx.wsHub,
          scrubber: ctx.scrubber,
          modelRouter: ctx.modelRouter as never,
          getOwnerTimezone: () =>
            ctx.configStore
              .getValue('global.owner_timezone')
              .then((v) => (typeof v === 'string' && v ? v : 'Asia/Shanghai'))
              .catch(() => 'Asia/Shanghai'),
          /*
           * A patrol wake gets the same executor tools as any other step, so a
           * manager pulse can roll its horizons, set a follow-up alarm, or
           * dispatch what it decided was needed. RBAC is the executor's, not a
           * second copy here.
           */
          patrolTools: KERNEL_TOOL_DEFINITIONS,
          runPatrolTool: createPatrolToolRunner(pool, dispatcher),
          /*
           * F13: a wake that finds a QUEUED task has to hand it over.
           *
           * `runTask` is the executor's own entry point — the same one the
           * TASK_DISPATCH handler calls — so there is one way a task starts. It
           * returns void, so success is read back from the status the executor
           * moved the row to: only a row that left QUEUED counts as dispatched.
           */
          dispatchQueuedTask: async ({ taskId }) => {
            await taskExecutor.runTask(taskId);
            const after = await pool.query<{ status: string }>(
              'SELECT status FROM tasks WHERE task_id = $1',
              [taskId],
            );
            const status = after.rows[0]?.status;
            return status !== undefined && status !== 'QUEUED';
          },
        },
        input,
      ),
    refreshSkillIndex: async () => {
      const indexed = ctx.skillHunt ? await ctx.skillHunt.huntNow() : { indexed: 0 };
      return { indexed: indexed.indexed };
    },
  });

  // Restore the persisted stop BEFORE any loop starts (F01): a restart must not
  // resume a town the owner halted.
  {
    const stop = await readEmergencyStop(pool);
    ctx.emergencyStopped = stop.stopped;
    if (stop.stopped) console.warn(`[boot] town stopped (epoch ${String(stop.epoch)})`);
  }

  // Spec 2.3: nothing a crash left behind may stay stranded.
  await runBootRecovery(pool, ctx.eventQueue);

  /*
   * A failed event must not be marked done: `dispatchOne` reports `handled:false`
   * instead of throwing, so marking the whole batch unconditionally would record
   * success for work that never ran and lose it for good. Failures go back to
   * PENDING with a counted attempt, and the queue's own breaker dead-letters them
   * once the retries are spent.
   */
  await ctx.eventQueue.start(pool, async (events) => {
    await drainEventBatch(pool, ctx.eventQueue, eventDispatcher, events);
  });

  const app = await buildTownApp(ctx, { logger: true });
  const host = process.env['TOWN_HTTP_HOST'] ?? '0.0.0.0';
  const port = Number(process.env['TOWN_HTTP_PORT'] ?? 18700);

  await app.listen({ host, port });

  // Telegram intake: NAT hosts have no public callback URL, so poll getUpdates.
  const telegramPoller = await bootTelegramFromTown({
    configStore: ctx.configStore,
    secretFor: (alias) => ctx.vaultCipher.readAll()[alias] ?? null,
    enqueue: (input) => ctx.eventQueue.enqueueEvent(pool, input),
    decideApproval: async (approvalId, approve) =>
      (
        await decideApprovalTx({
          ...approvalDeps(
            {
              pool,
              supervisor: ctx.supervisor,
              eventQueue: ctx.eventQueue,
              foundryOrchestrator,
              homeAssistant: ctx.homeAssistant,
            },
            'TELEGRAM',
          ),
          approvalId,
          decision: approve ? 'APPROVED' : 'REJECTED',
        })
      ).ok,
    warn: (m) => ctx.wsHub.publishAlert('TOAST_WARNING', { reason: 'Telegram poll: ' + m }),
  });

  /*
   * Shutdown is bounded, logged and own-timed.
   *
   * Measured on this host: every restart logged `stop-sigterm timed out. Killing.` then
   * `status=9/KILL`, with no shutdown line in the log at all — nine sequential awaits, no
   * timeout, no logging. The walk now lives in `services/shutdown-hooks.ts`: each step is
   * named and bounded, and the whole stop finishes inside the unit's TimeoutStopSec.
   */
  installShutdownHandlers({
    closeHttp: () => app.close(),
    stopLoops: () => {
      approvalNotifier.stop();
      depotNotifier.stop();
      maintenanceTicker.stop();
      scheduleTicker.stop();
      skillHunt.stop();
      telegramPoller?.stop();
    },
    stopEventQueue: () => ctx.eventQueue.stop(),
    shutdownSupervisor: () => ctx.supervisor.shutdownAll(),
    ...(ctx.internalProxy ? { closeInternalProxy: () => ctx.internalProxy!.close() } : {}),
    endPool: () => pool.end(),
  });
}

const isEntrypoint =
  Boolean(process.argv[1]?.match(/index\.(js|ts)$/));
if (isEntrypoint) void main();
