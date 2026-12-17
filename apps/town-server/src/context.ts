import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  AgentLifecycleService,
  AutonomousChronoEngine,
  EventQueueScheduler,
  SystemConfigStore,
} from '@ai-town/kernel-core';
import { MemorySearchService, NativeFactExtractor } from '@ai-town/memory-engine';
import {
  InternalProxyTokenRegistry,
  ModelRouter,
  QuotaLedgerService,
  startInternalProxyServer,
  type SleepFn,
} from '@ai-town/model-router';
import { NexusGraphService } from '@ai-town/nexus-graph';
import {
  PlaybookSanitizer,
  SecretScrubber,
  SkillSecurityScanner,
  VaultCipher,
  VaultSecretService,
} from '@ai-town/vault-security';
import type { ImChannel } from '@ai-town/zone-gateway';
import { DepotService, ZoneGatewayService } from '@ai-town/zone-gateway';
import { ProcessSupervisor } from '@ai-town/zone-runtime';
import type { Pool } from 'pg';
import { buildChannel, ImNotifier, type ImChannelConfig } from '@ai-town/zone-gateway';
import { reserveModelRequest, settleModelRequest } from './services/finance-service.js';
import { HomeAssistantService } from './services/home-assistant-service.js';
import { withResolvedImSecret } from './services/im-channel-secret.js';
import { SelfHealingService } from './services/self-healing.js';
import { requestSoftStopInspection } from './services/quota-lifecycle.js';
import { TownWebSocketHub } from './ws/town-hub.js';
import { RuntimeConfigReader } from './services/v72-runtime-config.js';

export interface InternalProxyHandle {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

export interface TownServerContext {
  readonly pool: Pool;
  readonly configStore: SystemConfigStore;
  readonly runtimeConfig?: RuntimeConfigReader;
  readonly vaultCipher: VaultCipher;
  readonly vaultSecrets: VaultSecretService;
  readonly scrubber: SecretScrubber;
  readonly sanitizer: PlaybookSanitizer;
  readonly skillScanner: SkillSecurityScanner;
  readonly modelRouter: ModelRouter;
  readonly quotaLedger: QuotaLedgerService;
  readonly lifecycle: AgentLifecycleService;
  readonly eventQueue: EventQueueScheduler;
  readonly chrono: AutonomousChronoEngine;
  readonly nexus: NexusGraphService;
  readonly supervisor: ProcessSupervisor;
  readonly gateway: ZoneGatewayService;
  readonly depot: DepotService;
  readonly memorySearch: MemorySearchService;
  /** Vectorises a retrieval query with the same model that vectorised the facts. */
  readonly embedQuery: (text: string) => Promise<number[] | null>;
  readonly factExtractor: NativeFactExtractor;
  readonly proxyTokenRegistry: InternalProxyTokenRegistry;
  readonly imNotifier: ImNotifier;
  /**
   * The Home Assistant bridge (spec §1.1 / §6.1).
   *
   * Constructed here rather than in the entrypoint because the routes need it
   * and the entrypoint already owns too much; `start()` is called separately so
   * a bridge that cannot connect never blocks the server from listening.
   */
  readonly homeAssistant: HomeAssistantService;
  /** Rebuilds IM channels from config + vault; used by the save route. */
  readonly buildImChannels: () => Promise<ImChannel[]>;
  /** Assigned once the WS hub exists (declared late in this factory). */
  selfHealing: SelfHealingService;
  /** Populated by the entrypoint once the hunt scheduler is constructed. */
  skillHunt?: { huntNow(): Promise<{ indexed: number; rejected: number; skipped: number }>; status(): unknown };
  /**
   * Cancels the in-flight model/tool call for an agent.
   *
   * Populated by the entrypoint, which owns the controller registry. Returns
   * true when something was actually cancelled. Without this, “abort” only
   * marked rows and the running request kept going until it finished.
   */
  abortAgent?: (agentId: string) => boolean;
  /**
   * Runs one declared tool for a zone on behalf of the console.
   *
   * `quick_action_buttons` widgets declare tools (a foundry zone's own
   * `tools.map.json`, or a municipal zone's schema) and the console had no way
   * to invoke one: the three buttons it drew were hardcoded lifecycle calls.
   * The dispatcher lives in the entrypoint, so the context carries the entry
   * point rather than a second registry — same arrangement as `abortAgent`.
   *
   * Destructive names are refused by the route, not here: an invocation has no
   * task to attach an approval to, and a tool that deletes files needs one.
   */
  invokeZoneTool?: (input: {
    zoneId: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<{ content: string; productive: boolean }>;
  /**
   * Runs one tool on behalf of a *side conversation*, with no task attached.
   *
   * Spec §1.2 iron law 7 lets the owner change settings and dispatch work by talking
   * to an idle agent. SIDEBAND had no tools at all, so a request like "把默认预算调到
   * 20 万" was acknowledged and never applied. The dispatcher lives in the entrypoint,
   * so the context carries this single entry point — the same arrangement as
   * `invokeZoneTool`, and for the same reason.
   *
   * `agentId` is the agent the owner is talking to; `canCallTool` has already filtered
   * the offered surface by that agent's role, and this runs only what was offered.
   */
  runChatTool?: (input: {
    agentId: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<{ content: string; productive: boolean }>;
  /**
   * The tools a side conversation may offer the model, already role-filtered.
   *
   * Empty when the host has not wired the dispatcher: the chat route then behaves
   * exactly as it did before tools existed, which is a working read-only channel.
   */
  chatToolDefinitions?: () => readonly unknown[];
  readonly wsHub: TownWebSocketHub;
  internalProxy: InternalProxyHandle | null;
  readonly dataDir: string;
  readonly hmacSecret: string;
  readonly sessionSecret: string;
  readonly masterKey: string;
  emergencyStopped: boolean;
}

export interface CreateTownServerContextOptions {
  readonly pool: Pool;
  readonly dataDir?: string;
  readonly vaultFilePath?: string;
  readonly masterKey?: string;
  readonly hmacSecret?: string;
  readonly sessionSecret?: string;
  readonly ownerTimezone?: string;
  readonly sleepFn?: SleepFn;
  readonly startInternalProxy?: boolean;
  readonly internalProxyPort?: number;
}

/**
 * Reads a secret or refuses to start.
 *
 * These three values used to fall back to constants committed in this file, so a
 * deployment that forgot `.env` would encrypt the vault, sign inspection
 * evidence and mint sessions with a key anybody could read from the repository.
 * Failing loudly is the only safe behaviour: an unset key must never mean "use
 * the public one".
 */
function requireSecret(name: string, explicit?: string): string {
  const value = explicit ?? process.env[name];
  if (!value || value.trim().length < 32) {
    throw new Error(
      `${name} is required (>=32 chars). Set it in the environment file or pass it explicitly; ` +
        'the vault, HMAC evidence and session tokens must not share a fallback constant.',
    );
  }
  return value;
}

export async function createTownServerContext(
  options: CreateTownServerContextOptions,
): Promise<TownServerContext> {
  const pool = options.pool;
  // Relative to the working directory so a clone anywhere works; the systemd unit
  // sets WorkingDirectory to the repository root.
  const dataDir = path.resolve(options.dataDir ?? process.env['TOWN_DATA_DIR'] ?? 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'depot'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'zones'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'zones-workspaces'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'skills-arsenal'), { recursive: true });

  const masterKey = requireSecret('TOWN_MASTER_KEY', options.masterKey);
  const hmacSecret = requireSecret('TOWN_HMAC_SECRET', options.hmacSecret);
  const sessionSecret = requireSecret('TOWN_SESSION_SECRET', options.sessionSecret);

  const configStore = new SystemConfigStore(pool);
  const vaultFilePath = options.vaultFilePath ?? path.join(dataDir, 'vault.enc');
  const vaultCipher = new VaultCipher({ vaultFilePath, masterKey });
  const vaultSecrets = new VaultSecretService(pool, vaultCipher);
  const scrubber = new SecretScrubber();

  try {
    const existingSecrets = vaultCipher.readAll();
    scrubber.registerSecrets(Object.values(existingSecrets));
  } catch {
    // Vault may not exist yet on first run; ignore safely.
  }

  const sanitizer = new PlaybookSanitizer();
  const skillScanner = new SkillSecurityScanner();
  const ownerTimezone =
    options.ownerTimezone ?? process.env['TOWN_OWNER_TIMEZONE'] ?? 'Asia/Shanghai';

  const wsHubRef: { current: TownWebSocketHub | null } = { current: null };
  // The burst callback has to flip `emergencyStopped`, which lives on the context
  // built further down. A ref defers the lookup to call time.
  const ctxRef: { current: TownServerContext | null } = { current: null };

  const quotaLedger = new QuotaLedgerService({
    pool,
    ownerTimezone,
    onYellowWarning: (ev) => {
      wsHubRef.current?.publishAlert('QUOTA_THRESHOLD_HIT', {
        level: 'YELLOW',
        scopeType: ev.ledger.scope_type,
        scopeId: ev.ledger.scope_id,
        ratio: ev.ratio,
      });
    },
    onSoftStop: (ev) => {
      wsHubRef.current?.publishAlert('QUOTA_THRESHOLD_HIT', {
        level: 'ORANGE_SOFT_STOP',
        scopeType: ev.ledger.scope_type,
        scopeId: ev.ledger.scope_id,
        ratio: ev.ratio,
      });
      /*
       * Spec 8.3 #2: an orange soft stop asks a supervisor to inspect and decide
       * whether to release reserve budget. Publishing the threshold and stopping
       * there left the decision to the executor, which can only say "no more".
       */
      if (ev.taskId && ev.zoneId) {
        void requestSoftStopInspection(
          {
            pool,
            wsHub: {
              publishAlert: (kind: string, frame: Record<string, unknown>) =>
                wsHubRef.current?.publishAlert(kind, frame),
              publishVisual: (kind: string, frame: Record<string, unknown>) =>
                wsHubRef.current?.publishVisual(kind, frame),
            },
            /*
             * Enqueued directly rather than through the queue object: this callback
             * is built before the queue is attached to the context, and a queued row
             * is the same row either way.
             */
            enqueueDispatch: async ({
              taskId,
              agentId,
              reason,
            }: {
              taskId: string;
              agentId: string;
              reason: string;
            }) => {
              await pool.query(
                `INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
                 VALUES ('TASK_DISPATCH', $1, 90, $2::jsonb)`,
                [agentId, JSON.stringify({ taskId, fromQuotaInspection: reason })],
              );
            },
          },
          {
            taskId: ev.taskId,
            zoneId: ev.zoneId,
            ratio: ev.ratio,
          },
        ).catch(() => undefined);
      }
    },
    onRedLock: (ev) => {
      wsHubRef.current?.publishAlert('QUOTA_THRESHOLD_HIT', {
        level: 'RED_LOCKED',
        scopeType: ev.ledger.scope_type,
        scopeId: ev.ledger.scope_id,
        ratio: ev.ratio,
      });
    },
    /*
     * Spec §5.3: a burst means something is looping, not that the town is busy.
     * The window has already been over the limit for five minutes of wall clock,
     * which no honest workload produces, so the response is to stop rather than
     * to warn. `emergencyStopped` is the flag the executor checks before each
     * hop, so setting it halts every running task at its next boundary.
     */
    onBurstTrip: (info) => {
      if (ctxRef.current) ctxRef.current.emergencyStopped = true;
      wsHubRef.current?.publishAlert('QUOTA_BURST_TRIPPED', {
        level: 'RED_LOCKED',
        windowTotal: info.windowTotal,
        limitTokens: info.limitTokens,
        emergencyStopped: true,
      });
    },
  });

  const modelRouter = new ModelRouter({
    pool,
    getSecret: async (vaultRef: string) => vaultSecrets.resolveSecretForZone(vaultRef, 'zone.vault'),
    quotaLedger,
    ownerTimezone,
    sleepFn: options.sleepFn,
    accounting: {
      async reserve(input) {
        const reg = await pool.query<{ reg: string | null }>(`SELECT to_regclass('model_requests')::text AS reg`);
        if (!reg.rows[0]?.reg) return null;
        const row = await reserveModelRequest(pool, input);
        return row.request_id;
      },
      async settle(requestId, input) {
        await settleModelRequest(pool, requestId, input);
      },
    },
  });

  // IM channels (spec 8.2). Each entry names a vault alias; the plaintext
  // webhook/token is resolved here and never leaves this scope.
  /**
   * Builds the live IM channels from `im.channels` and the vault.
   *
   * A channel whose secret does not resolve is skipped: a half-configured
   * provider must not break startup, and it must not pretend to be loadable in
   * the console either. Called at boot and again whenever the owner saves the
   * form, so the two paths resolve secrets identically.
   */
  const buildImChannels = async (): Promise<ImChannel[]> => {
    const configured = (await configStore.getValue('im.channels').catch(() => [])) as unknown;
    if (!Array.isArray(configured)) return [];
    return configured.flatMap((entry) => {
      const cfg = entry as ImChannelConfig;
      const resolved = vaultCipher.readAll()[cfg.secretAlias];
      if (!resolved) return [];
      return [
        buildChannel(
          { ...cfg, options: withResolvedImSecret(cfg.kind, resolved, cfg.options) },
          fetch,
        ),
      ];
    });
  };

  const imChannels = await buildImChannels();

  const imNotifier = new ImNotifier({
    channels: imChannels,
    quietHoursSpec: String(
      await configStore.getValue('notify.quiet_hours').catch(() => '23:30-08:00'),
    ),
    ownerTimezone: String(
      await configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
    ),
    onChannelError: (kind, detail) => {
      wsHubRef.current?.publishAlert('TOAST_ERROR', { reason: `IM ${kind}: ${detail}` });
    },
  });

  /*
   * Home Assistant (spec §1.1): a perception source, so it is wired with the
   * rest of perception rather than as an optional integration. The token is
   * resolved from the vault on every reconnect — this object never holds one.
   */
  const homeAssistant = new HomeAssistantService({
    pool,
    configStore,
    vaultCipher,
    scrubber,
    onAlert: (level, reason) => {
      wsHubRef.current?.publishAlert('TOAST_WARNING', { reason: `Home Assistant: ${reason}`, level });
    },
  });

  const lifecycle = new AgentLifecycleService(pool);
  const eventQueue = new EventQueueScheduler({
    onDeadLetterAlert: (alert) => {
      wsHubRef.current?.publishAlert('TOAST_ERROR', {
        reason: alert.reason,
        eventId: alert.eventId,
        eventType: alert.eventType,
        targetAgentId: alert.targetAgentId,
      });
    },
  });
  const chrono = new AutonomousChronoEngine();
  const nexus = new NexusGraphService();
  const supervisor = new ProcessSupervisor({
    onZoneSlept: (zoneId, reason) => {
      wsHubRef.current?.publishVisual('ZONE_PROGRESS_UPDATED', { zoneId, status: 'SLEEPING', reason });
    },
    /*
     * A background job that finishes has to say so.
     *
     * `register_async_job` parks the task in WAITING_ASYNC and the agent sleeps
     * at zero token cost, waiting for `ZONE_JOB_FINISHED`. The supervisor has
     * always accepted this callback and nothing supplied it, so a detached job
     * could run to completion and the task would stay parked forever.
     */
    onAsyncJobExit: (zoneId, jobId, exitCode, stdoutTail) => {
      void eventQueue
        .enqueueEvent(pool, {
          eventType: 'ZONE_JOB_FINISHED',
          priority: 70,
          payload: {
            zoneId,
            jobId,
            exitCode,
            resultPreview: scrubber.scrub(stdoutTail).slice(0, 800),
          },
        })
        .then(() => {
          wsHubRef.current?.publishVisual('ZONE_JOB_FINISHED', { zoneId, jobId, exitCode });
        })
        .catch(() => undefined);
    },
  });
  const depot = new DepotService({
    depotRoot: path.join(dataDir, 'depot'),
    db: pool,
  });
  const gateway = new ZoneGatewayService({
    pool,
    hmacSecret,
    depotService: depot,
  });

  const memorySearch = new MemorySearchService(pool);

  /*
   * One embedding entry point, used for both directions: facts are vectorised on
   * write and the task objective is vectorised on read. Retrieval existed but
   * had no caller, so a `HYBRID_RRF` query could never be built — and without a
   * query vector `searchMemories` silently degrades to trigram-only.
   */
  const embedSystemText = async (text: string): Promise<number[] | null> => {
    const res = await modelRouter.createEmbedding({
      input: [text],
      quotaContext: { isSystemOverhead: true, zoneId: 'zone.library' },
    });
    if (!res || !Array.isArray(res.embeddings) || res.embeddings.length === 0) {
      return null;
    }
    const vector = res.embeddings[0];
    return Array.isArray(vector) && vector.length > 0 ? vector : null;
  };

  const factExtractor = new NativeFactExtractor({
    pool,
    llm: {
      callStructured: async ({ systemPrompt, userPrompt }) => {
        const res = await modelRouter.chatCompletion({
          routingTag: 'tier:workhorse',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          quotaContext: { isSystemOverhead: true, zoneId: 'zone.library' },
        });
        return {
          rawText: res.message.content ?? '{}',
          usage: {
            promptTokens: res.usage.promptTokens,
            thinkingTokens: res.usage.thinkingTokens,
            outputTokens: res.usage.completionTokens,
          },
        };
      },
    },
    /*
     * Vectorise each fact on write so `HYBRID_RRF` retrieval has something to
     * match on (spec §3.2).
     *
     * The embedding call is charged to SYSTEM_OVERHEAD like the extraction call
     * above: the owner did not ask for this specific request, the memory engine
     * did. `createEmbedding` returns null when no EMBEDDING model is configured,
     * which the extractor treats as "store without a vector" — that is the
     * documented TRGM_ONLY_FALLBACK state, not an error.
     */
    embed: embedSystemText,
  });

  const proxyTokenRegistry = new InternalProxyTokenRegistry();
  let internalProxy: InternalProxyHandle | null = null;
  if (options.startInternalProxy) {
    const port = options.internalProxyPort ?? Number(process.env['TOWN_INTERNAL_PROXY_PORT'] ?? 18701);
    internalProxy = await startInternalProxyServer({
      router: modelRouter,
      tokenRegistry: proxyTokenRegistry,
      scrubOutput: (text) => scrubber.scrub(text),
      host: '127.0.0.1',
      port,
    });
  }

  const ctx: TownServerContext = {
    pool,
    configStore,
    runtimeConfig: new RuntimeConfigReader(configStore),
    vaultCipher,
    vaultSecrets,
    scrubber,
    sanitizer,
    skillScanner,
    modelRouter,
    quotaLedger,
    lifecycle,
    eventQueue,
    chrono,
    nexus,
    supervisor,
    gateway,
    depot,
    memorySearch,
    embedQuery: embedSystemText,
    factExtractor,
    proxyTokenRegistry,
    imNotifier,
    buildImChannels,
    homeAssistant,
    selfHealing: undefined as unknown as SelfHealingService,
    wsHub: null as unknown as TownWebSocketHub,
    internalProxy,
    dataDir,
    hmacSecret,
    sessionSecret,
    masterKey,
    emergencyStopped: false,
  };

  ctxRef.current = ctx;
  const wsHub = new TownWebSocketHub(ctx);

  // Constructed after wsHub exists; the service only needs it at call time.
  ctx.selfHealing = new SelfHealingService({
    pool,
    wsHub,
    scrubber,
    ownerTimezone,
    l1MaxRetries: 3,
    maxManagerReworks: 3,
    retentionDays: 7,
  });
  wsHubRef.current = wsHub;
  (ctx as { wsHub: TownWebSocketHub }).wsHub = wsHub;

  return ctx;
}
