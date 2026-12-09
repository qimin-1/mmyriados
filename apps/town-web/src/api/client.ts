import type { AutonomyMode, ChatMode } from '@ai-town/shared-types';
import type {
  ActivationLogRecord,
  AgentChatMessage,
  ApiEndpointRecord,
  ApiModelRecord,
  ApprovalRecord,
  BootstrapStatus,
  DossierNodeRecord,
  HostDoctorReport,
  HostDoctorToolStatus,
  NexusEdgeRecord,
  NexusNodeRecord,
  PlaybookRecord,
  QuotaLedgerRecord,
  SkillRecord,
  TownAgent,
  TownUser,
  TownZone,
} from '../types/town';
import type { WeatherReport } from '../world/worldTypes';

export class ApiError extends Error {
  readonly status: number;
  readonly healActionId?: string;
  /**
   * Seconds the caller must wait, taken from the `Retry-After` header.
   *
   * Both rate-limiting layers send it (nginx's 429 and the application's), and
   * without it the login screen can only say "too many attempts" with no
   * indication of when trying again will work.
   */
  readonly retryAfterSec?: number;

  constructor(status: number, message: string, healActionId?: string, retryAfterSec?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.healActionId = healActionId;
    this.retryAfterSec = retryAfterSec;
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers ?? {});
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, {
    credentials: 'include',
    ...init,
    headers,
  });

  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { message: text };
    }
  }

  if (!response.ok) {
    const msg =
      (typeof parsed.message === 'string' && parsed.message) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      `请求失败 (${response.status})`;
    const healId = typeof parsed.healActionId === 'string' ? parsed.healActionId : undefined;
    // `Retry-After` is either delta-seconds or an HTTP date; only the numeric
    // form is produced by either limiter here, and anything else is ignored
    // rather than guessed at.
    const retryHeader = response.headers.get('retry-after');
    const retrySeconds = retryHeader === null ? undefined : Number(retryHeader);
    const retryAfterSec =
      retrySeconds !== undefined && Number.isFinite(retrySeconds) && retrySeconds > 0
        ? Math.ceil(retrySeconds)
        : undefined;
    throw new ApiError(response.status, msg, healId, retryAfterSec);
  }

  return parsed as unknown as T;
}

export const townApi = {
  health: () => requestJson<{ ok: boolean }>('/api/health'),

  /**
   * The live weather reading, or null when no provider is configured on the server.
   *
   * The server does the calling, so nothing about the provider — including any key it needs —
   * is ever in the bundle. A provider that needs credentials reads them from its own environment.
   */
  getWorldWeather: async (): Promise<WeatherReport | null> => {
    const raw = await requestJson<Record<string, unknown> | null>('/api/world/weather');
    if (!raw || typeof raw.weather !== 'string') return null;
    return {
      weather: raw.weather as WeatherReport['weather'],
      temperatureC: typeof raw.temperatureC === 'number' ? raw.temperatureC : null,
      wind: typeof raw.wind === 'number' ? raw.wind : null,
      source: typeof raw.source === 'string' ? raw.source : 'unknown',
      observedAt: typeof raw.observedAt === 'string' ? raw.observedAt : new Date().toISOString(),
    };
  },

  getBootstrapStatus: async (): Promise<BootstrapStatus> => {
    const raw = await requestJson<Record<string, unknown>>('/api/bootstrap/status');
    const hasUsers = Boolean(raw.hasOwner ?? raw.hasUsers ?? false);
    const hasEndpoints = Number(raw.endpointsCount ?? 0) > 0 || Boolean(raw.hasEndpoints);
    const hasChatModel = Number(raw.modelsCount ?? 0) > 0 || Boolean(raw.hasChatModel);
    return {
      needsUserSetup: !hasUsers,
      needsModelSetup: Boolean(raw.needsFirstRunWizard ?? (!hasEndpoints || !hasChatModel)),
      hasUsers,
      hasEndpoints,
      hasChatModel,
      nextPulseAt: typeof raw.nextPulseAt === 'string' ? raw.nextPulseAt : null,
      timezone: typeof raw.timezone === 'string' ? raw.timezone : undefined,
    };
  },

  getHostDoctor: async (): Promise<HostDoctorReport> => {
    const raw = await requestJson<Record<string, unknown>>('/api/bootstrap/host-doctor');
    if (Array.isArray(raw.tools)) {
      return raw as unknown as HostDoctorReport;
    }
    const checks = (raw.checks ?? {}) as Record<
      string,
      { available: boolean; path?: string | null; version?: string | null }
    >;
    const names: Array<HostDoctorToolStatus['name']> = ['git', 'uv', 'python3', 'bwrap', 'pg_dump'];
    const tools: HostDoctorToolStatus[] = names.map((name) => {
      const c = checks[name];
      return {
        name,
        available: Boolean(c?.available),
        version: c?.version ?? undefined,
        path: c?.path ?? undefined,
        required: name === 'git' || name === 'uv' || name === 'python3',
      };
    });
    return {
      ok: Boolean(raw.allGreen ?? tools.every((t) => t.available)),
      tools,
    };
  },

  installUv: () => requestJson<{ ok: boolean; path?: string; message?: string }>('/api/bootstrap/install-uv', { method: 'POST' }),

  setupAuth: (body: { username: string; password: string; displayName?: string }) =>
    requestJson<{ ok: boolean; user: TownUser; wsTicket?: string }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username: body.username, password: body.password }),
    }),
  login: (body: { username: string; password: string }) =>
    requestJson<{ ok: boolean; user: TownUser; wsTicket?: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  logout: () => requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  /**
   * A 90-second, single-use WebSocket ticket.
   *
   * The socket handshake cannot set an Authorization header from the browser, so
   * the credential has to ride in the URL — where it must not be the 30-day
   * session token.
   */
  mintWsTicket: () =>
    requestJson<{ ok: boolean; ticket: string; expiresAt: string; expiresInSeconds: number }>(
      '/api/ws-ticket',
      { method: 'POST' },
    ),

  getConfig: async () => {
    const raw = await requestJson<{ version: number; values?: Record<string, unknown>; configs?: Record<string, unknown> }>('/api/config');
    return {
      version: raw.version,
      configs: raw.values ?? raw.configs ?? {},
    };
  },
  patchConfig: (updates: Record<string, unknown>) =>
    requestJson<{ ok: boolean; version: number; values?: Record<string, unknown> }>('/api/config', {
      method: 'PATCH',
      body: JSON.stringify({ updates }),
    }),
  setAutonomyMode: (mode: AutonomyMode) =>
    requestJson<{ ok: boolean }>('/api/config', {
      method: 'PATCH',
      body: JSON.stringify({ key: 'global.autonomy_mode', value: mode }),
    }),
  emergencyStop: () => requestJson<{ ok: boolean }>('/api/town/emergency-stop', { method: 'POST' }),
  resumeTown: () => requestJson<{ ok: boolean }>('/api/town/resume', { method: 'POST' }),

  getZones: () => requestJson<{ zones: TownZone[] }>('/api/zones'),
  patchZone: (zoneId: string, body: Record<string, unknown>) =>
    requestJson<{ zone: TownZone }>(`/api/zones/${encodeURIComponent(zoneId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  pauseZone: (zoneId: string) =>
    requestJson<{ ok: boolean }>(`/api/zones/${encodeURIComponent(zoneId)}/pause`, { method: 'POST' }),
  resumeZone: (zoneId: string) =>
    requestJson<{ ok: boolean }>(`/api/zones/${encodeURIComponent(zoneId)}/resume`, { method: 'POST' }),
  restartZone: (zoneId: string) =>
    requestJson<{ ok: boolean }>(`/api/zones/${encodeURIComponent(zoneId)}/restart`, { method: 'POST' }),
  deleteZone: (zoneId: string) =>
    requestJson<{ ok: boolean }>(`/api/zones/${encodeURIComponent(zoneId)}`, { method: 'DELETE' }),

  foundryWish: (wish: string, displayName?: string) =>
    requestJson<{ ok: boolean; taskId?: string; message?: string }>('/api/foundry/wish', {
      method: 'POST',
      body: JSON.stringify({ wishText: wish, displayName }),
    }),
  foundryImportRepo: (repoUrl: string, displayName?: string) =>
    requestJson<{ ok: boolean; taskId?: string; message?: string }>('/api/foundry/import-repo', {
      method: 'POST',
      body: JSON.stringify({ repoUrl, displayName }),
    }),

  getAgents: () => requestJson<{ agents: TownAgent[] }>('/api/agents'),
  /** Edits one agent's routing knobs; `null` clears a pin back to the pool. */
  patchAgent: (
    agentId: string,
    body: {
      display_name?: string;
      routing_tag?: string;
      preferred_model_id?: string | null;
      pinned_zone_id?: string | null;
      persona_card?: string;
    },
  ) =>
    requestJson<{ agent: TownAgent }>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  recallAgent: (agentId: string) =>
    requestJson<{ ok: boolean }>(`/api/agents/${encodeURIComponent(agentId)}/recall`, { method: 'POST' }),
  getAgentMessages: (agentId: string, limit = 15, beforeSeq?: number) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (beforeSeq !== undefined) qs.set('before_seq', String(beforeSeq));
    return requestJson<{ messages: AgentChatMessage[]; hasMore: boolean }>(
      `/api/agents/${encodeURIComponent(agentId)}/messages?${qs.toString()}`,
    );
  },
  sendAgentMessage: (
    agentId: string,
    body: {
      content: string;
      chatMode: ChatMode;
      attachments?: Array<{ name: string; mime?: string; dataBase64?: string; uri?: string }>;
    },
  ) =>
    requestJson<{
      ok: boolean;
      userMessage?: AgentChatMessage;
      replyMessage?: AgentChatMessage;
      queued?: boolean;
      /**
       * Present on SIDEBAND replies: a digest of what the prompt contained.
       * The shape mirrors the server's `contextPreview`; kept loose here so a
       * newer server can add fields without breaking an older client.
       */
      contextPreview?: {
        persona: { present: boolean; chars: number; displayName: string; role: string };
        memoryBlocks: Array<{ label: string; chars: number; hasContent: boolean }>;
        historyTurns: number;
        snapshot: {
          agentId: string;
          lifecycleState: string;
          currentZoneId: string;
          currentZoneName: string | null;
          activeTaskId: string | null;
          taskStatus: string | null;
          stepSeq: number | null;
        };
        promptChars: number;
        maxTokens: number;
      };
    }>(`/api/agents/${encodeURIComponent(agentId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        content: body.content,
        mode: body.chatMode,
        attachments: body.attachments ?? [],
      }),
    }),
  abortAgent: (agentId: string) =>
    requestJson<{ ok: boolean }>(`/api/agents/${encodeURIComponent(agentId)}/abort`, { method: 'POST' }),

  /*
   * GET and PUT both answer `{ prompt: row }`; the row is what carries
   * `active_prompt_text` / `factory_default_text`. The declaration here used to
   * be the flat row, so the inspector read `res.active_prompt_text` off the
   * envelope and always got `undefined` — the prompt tab rendered an empty
   * textarea and a save of that empty text would have wiped the template.
   */
  getPrompt: (key: string) =>
    requestJson<{
      prompt: {
        template_key: string;
        active_prompt_text: string;
        factory_default_text: string;
        version_num: number;
      };
    }>(`/api/prompts/${encodeURIComponent(key)}`),
  updatePrompt: (key: string, activePromptText: string) =>
    requestJson<{ prompt: { active_prompt_text: string } }>(
      `/api/prompts/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ activePromptText }),
      },
    ),
  resetPrompt: (key: string) =>
    requestJson<{ ok: boolean; prompt: { active_prompt_text: string } }>(
      `/api/prompts/${encodeURIComponent(key)}/reset`,
      { method: 'POST' },
    ),

  getEndpoints: () => requestJson<{ endpoints: ApiEndpointRecord[] }>('/api/endpoints'),
  createEndpoint: async (body: {
    endpoint_id?: string;
    display_name: string;
    protocol_type: string;
    base_url: string;
    api_key: string;
    daily_virtual_quota?: number;
  }) => {
    const endpointId = body.endpoint_id ?? `ep_${Date.now().toString(36)}`;
    const secretAlias = `llm_key_${endpointId}`;
    await requestJson('/api/vault/secrets', {
      method: 'POST',
      body: JSON.stringify({
        secretAlias,
        displayName: `${body.display_name} API Key`,
        secretCategory: 'LLM_API_KEY',
        allowedZoneIds: ['zone.vault'],
        plaintextValue: body.api_key,
      }),
    });
    return requestJson<{ endpoint: ApiEndpointRecord }>('/api/endpoints', {
      method: 'POST',
      body: JSON.stringify({
        endpoint_id: endpointId,
        display_name: body.display_name,
        protocol_type: body.protocol_type,
        base_url: body.base_url,
        api_key_vault_ref: secretAlias,
        daily_virtual_quota: body.daily_virtual_quota,
      }),
    });
  },
  fetchEndpointModels: (endpointId: string) =>
    requestJson<{
      ok: boolean;
      models: Array<{ id: string; displayName?: string; contextLimit?: number }>;
      modelIds: string[];
    }>(`/api/endpoints/${encodeURIComponent(endpointId)}/fetch-models`, {
      method: 'POST',
    }),
  /**
   * Imports several ticked models at once.
   *
   * One call instead of N: a partial failure still reports every line, so the
   * wizard can show "9 added, 3 already existed" rather than a stack trace.
   */
  importModels: (
    endpointId: string,
    models: Array<{ modelName: string; contextLimit?: number }>,
  ) =>
    requestJson<{
      endpointId: string;
      created: number;
      failed: number;
      results: Array<{ modelName: string; modelId?: string; ok: boolean; error?: string }>;
    }>('/api/models/batch', {
      method: 'POST',
      body: JSON.stringify({ endpointId, models }),
    }),
  unbanEndpoint: (endpointId: string) =>
    requestJson<{ ok: boolean }>(`/api/endpoints/${encodeURIComponent(endpointId)}/unban`, { method: 'POST' }),
  deleteEndpoint: (endpointId: string) =>
    requestJson<{ ok: boolean }>(`/api/endpoints/${encodeURIComponent(endpointId)}`, { method: 'DELETE' }),
  cloneEndpoint: (sourceId: string, body: { endpointId: string; displayName: string }) =>
    requestJson<{ endpoint: ApiEndpointRecord }>(
      `/api/endpoints/${encodeURIComponent(sourceId)}/clone`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  getModels: () => requestJson<{ models: ApiModelRecord[] }>('/api/models'),
  createModel: (body: {
    model_id?: string;
    endpoint_id: string;
    model_name: string;
    model_kind?: 'CHAT' | 'EMBEDDING';
    routing_tags?: string[];
  }) => {
    const modelId = body.model_id ?? `${body.endpoint_id}:${body.model_name}`;
    return requestJson<{ model: ApiModelRecord }>('/api/models', {
      method: 'POST',
      body: JSON.stringify({ ...body, model_id: modelId }),
    });
  },
  patchModel: (modelId: string, body: Record<string, unknown>) =>
    requestJson<{ model: ApiModelRecord }>(`/api/models/${encodeURIComponent(modelId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  cloneModel: (sourceId: string, body: { targetEndpointId: string; modelId: string }) =>
    requestJson<{ model: ApiModelRecord }>(`/api/models/${encodeURIComponent(sourceId)}/clone`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  probeModel: (modelId: string) =>
    requestJson<{ ok: boolean; latencyMs?: number; tokensPerSec?: number; supportsTools?: boolean }>(
      `/api/models/${encodeURIComponent(modelId)}/probe`,
      { method: 'POST' },
    ),
  testChatModel: (modelId: string, prompt?: string) =>
    requestJson<{ ok: boolean; reply?: string; latencyMs?: number }>(
      `/api/models/${encodeURIComponent(modelId)}/test-chat`,
      { method: 'POST', body: JSON.stringify({ prompt: prompt ?? '你好，请回复 OK' }) },
    ),

  getQuotaLedgers: () => requestJson<{ ledgers: QuotaLedgerRecord[] }>('/api/quota/ledgers'),
  topupQuota: (body: { scopeType: string; scopeId: string; tokens: number }) =>
    requestJson<{ ok: boolean }>('/api/quota/topup', {
      method: 'POST',
      body: JSON.stringify({ scopeType: body.scopeType, scopeId: body.scopeId, topupTokens: body.tokens }),
    }),

  getVaultSecrets: async () => {
    const res = await requestJson<{
      secrets: Array<{ secretAlias: string; displayName: string; secretCategory: string; rotatedAt?: string }>;
    }>('/api/vault/secrets');
    return {
      secrets: res.secrets.map((s) => ({
        secret_alias: s.secretAlias,
        category: s.secretCategory,
        updated_at: String(s.rotatedAt ?? ''),
      })),
    };
  },
  upsertVaultSecret: (body: { secret_alias: string; category: string; plaintext_value: string }) =>
    requestJson<{ ok: boolean }>('/api/vault/secrets', {
      method: 'POST',
      body: JSON.stringify({
        secretAlias: body.secret_alias,
        displayName: body.secret_alias,
        secretCategory: body.category,
        allowedZoneIds: ['zone.vault'],
        plaintextValue: body.plaintext_value,
      }),
    }),

  getApprovals: () => requestJson<{ approvals: ApprovalRecord[] }>('/api/approvals'),
  decideApproval: (approvalId: string, decision: 'APPROVED' | 'REJECTED', note?: string) =>
    requestJson<{ ok: boolean }>(`/api/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision, note }),
    }),
  completeScreenHandoff: (taskId: string) =>
    requestJson<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/screen-handoff-done`, { method: 'POST' }),

  getArchivesTree: (parentId?: string | null) => {
    const qs = parentId ? `?parent_id=${encodeURIComponent(parentId)}` : '';
    return requestJson<{ nodes: DossierNodeRecord[] }>(`/api/archives/tree${qs}`);
  },
  getPlaybooks: () => requestJson<{ playbooks: PlaybookRecord[] }>('/api/library/playbooks'),
  patchPlaybook: (id: string, body: Record<string, unknown>) =>
    requestJson<{ playbook: PlaybookRecord }>(`/api/library/playbooks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  uploadLibraryDoc: (body: { title: string; content: string; scopeZoneId?: string }) =>
    requestJson<{ ok: boolean }>('/api/library/docs/upload', { method: 'POST', body: JSON.stringify(body) }),

  getSkills: () => requestJson<{ skills: SkillRecord[] }>('/api/skills'),
  importSkill: (body: { repoUrl: string; displayName?: string }) =>
    requestJson<{ skill: SkillRecord }>('/api/skills', { method: 'POST', body: JSON.stringify(body) }),
  syncSkill: (skillId: string) =>
    requestJson<{ ok: boolean }>(`/api/skills/${encodeURIComponent(skillId)}/sync`, { method: 'POST' }),
  rollbackSkill: (skillId: string) =>
    requestJson<{ ok: boolean }>(`/api/skills/${encodeURIComponent(skillId)}/rollback`, { method: 'POST' }),

  getNexusGraph: () => requestJson<{ nodes: NexusNodeRecord[]; edges: NexusEdgeRecord[] }>('/api/nexus/graph'),

  // --- WP-06: edge devices, pairing, IM channels, strategy, audit -----------
  getEdgeDevices: () =>
    requestJson<{
      devices: Array<{
        device_id: string;
        device_type: string;
        online_status: string;
        latest_metrics: Record<string, unknown>;
        last_seen_at: string;
        paired_at: string | null;
      }>;
    }>('/api/edge/devices'),

  createPairingCode: (deviceType: string) =>
    requestJson<{ ok: boolean; pairingCode: string; deviceType: string; expiresAt: string }>(
      '/api/edge/pairing-code',
      { method: 'POST', body: JSON.stringify({ deviceType }) },
    ),

  revokeEdgeDevice: (deviceId: string) =>
    requestJson<{ ok: boolean }>(`/api/edge/devices/${encodeURIComponent(deviceId)}/revoke`, {
      method: 'POST',
    }),

  getImChannels: () =>
    requestJson<{
      channels: Array<{
        kind: string;
        secretAlias: string;
        secretResolved: boolean;
        options?: Record<string, string>;
      }>;
      quietHours: string;
      digestEnabled: boolean;
    }>('/api/im/channels'),

  saveImChannels: (body: {
    channels: Array<{ kind: string; secretAlias: string; options?: Record<string, string> }>;
    quietHours?: string;
    digestEnabled?: boolean;
  }) =>
    requestJson<{ ok: boolean; channels: number; appliesAfterRestart: boolean }>('/api/im/channels', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  testImChannel: () =>
    requestJson<{ ok: boolean; delivered: number; failed?: number; message?: string }>('/api/im/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getHorizons: (scopeType: string, scopeId: string) => {
    const qs = new URLSearchParams({ scopeType, scopeId });
    return requestJson<{ horizons: Record<string, unknown> }>(`/api/strategy/horizons?${qs.toString()}`);
  },

  rollHorizons: (body: {
    scopeType: string;
    scopeId: string;
    ownerAgentId: string;
    h1Current?: Record<string, unknown>;
    h2NextReady?: Record<string, unknown>;
    h3LongTerm?: Record<string, unknown>;
  }) =>
    requestJson<{ horizons: Record<string, unknown> }>('/api/strategy/horizons/roll', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  promoteHorizons: (body: {
    scopeType: string;
    scopeId: string;
    branch: 'success' | 'blocked';
    nextH2?: Record<string, unknown>;
  }) =>
    requestJson<{ result: Record<string, unknown> }>('/api/strategy/horizons/promote', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  openWarRoom: (body: {
    convenerAgentId: string;
    participantIds: string[];
    topic: string;
  }) =>
    requestJson<{ session: Record<string, unknown> }>('/api/war-room', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  resolveWarRoom: (id: string, body: { finalResolution: Record<string, unknown>; status: string }) =>
    requestJson<{ session: Record<string, unknown> }>(
      `/api/war-room/${encodeURIComponent(id)}/resolve`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  spawnClones: (agentId: string, body: { count: number }) =>
    requestJson<{ spawned: Array<Record<string, unknown>> }>(
      `/api/agents/${encodeURIComponent(agentId)}/clones`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  getAuditExceptions: (limit = 50) =>
    requestJson<{
      exceptions: Array<{
        event_id: string;
        summary: string;
        payload: Record<string, unknown>;
        created_at: string;
      }>;
    }>(`/api/audit/exceptions?limit=${limit}`),

  getAuditSweepPreview: () =>
    requestJson<{ deadRows: number; zombieSchedules: number; nextAuditAt: string }>(
      '/api/audit/sweep-preview',
    ),

  getAuditTaskLadder: (taskId: string) =>
    requestJson<{
      task: { task_id: string; title: string; status: string; target_zone_id: string };
      ladder: {
        l1Retries: number;
        maxL1Retries: number;
        reworks: number;
        maxReworks: number;
        escalated: boolean;
      };
      activations: Array<{
        summary_text: string;
        wakeup_source: string;
        status: string;
        created_at: string;
      }>;
    }>(`/api/audit/task/${encodeURIComponent(taskId)}/ladder`),

  healTask: (taskId: string) =>
    requestJson<{ ok: boolean; outcome: unknown }>(
      `/api/tasks/${encodeURIComponent(taskId)}/heal`,
      { method: 'POST' },
    ),

  auditSweep: () =>
    requestJson<{ ok: boolean; summary: unknown; nextAuditAt: string }>('/api/audit/sweep', {
      method: 'POST',
    }),

  getSessions: (status: 'all' | 'active' | 'ended' = 'all', limit = 100) =>
    requestJson<{
      sessions: Array<{
        sessionId: string;
        userId: string;
        username: string;
        role: string;
        createdAt: string;
        expiresAt: string;
        revokedAt: string | null;
        expired: boolean;
        current: boolean;
      }>;
      counts: { active: number; ended: number; total: number };
    }>(`/api/sessions?status=${status}&limit=${limit}`),

  revokeSession: (sessionId: string) =>
    requestJson<{ ok: boolean; sessionId: string; revokedAt: string; self: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/revoke`,
      { method: 'POST' },
    ),

  revokeOtherSessions: () =>
    requestJson<{ ok: boolean; revokedCount: number; keptSessionId: string }>(
      '/api/sessions/revoke-others',
      { method: 'POST' },
    ),

  pruneSessions: () =>
    requestJson<{ ok: boolean; deletedCount: number }>('/api/sessions/prune', { method: 'POST' }),

  previewNexusBlast: (nodeId: string) =>
    requestJson<{
      rootNodeId: string;
      rootNode: NexusNodeRecord | null;
      impactedNodes: Array<{ node: NexusNodeRecord; depth: number; viaEdgeId: string; path: string[] }>;
      impactedEdges: NexusEdgeRecord[];
      byDimension: Record<string, number>;
      maxDepthReached: number;
    }>('/api/nexus/preview-blast', {
      method: 'POST',
      body: JSON.stringify({ nodeId }),
    }),
  cascadeSwitchNexus: (nodeId: string, patch?: Record<string, unknown>) =>
    requestJson<{ ok: boolean; verifiedCount?: number }>('/api/nexus/cascade-switch', {
      method: 'POST',
      body: JSON.stringify({ nodeId, patch }),
    }),

  getTelemetryOverview: async () => {
    const raw = await requestJson<Record<string, unknown>>('/api/telemetry/overview');
    const ledgers = Array.isArray(raw.quotaLedgers) ? (raw.quotaLedgers as QuotaLedgerRecord[]) : [];
    const totalTokensToday =
      typeof raw.totalTokensToday === 'number'
        ? raw.totalTokensToday
        : ledgers.reduce((sum, l) => sum + Number(l.consumed_tokens || 0), 0);
    const agentsByState = Array.isArray(raw.agentsByState)
      ? (raw.agentsByState as Array<{ lifecycle_state: string; count: number }>)
      : [];
    const activeAgents =
      typeof raw.activeAgents === 'number'
        ? raw.activeAgents
        : agentsByState.filter((r) => r.lifecycle_state !== 'IDLE').reduce((s, r) => s + Number(r.count || 0), 0);
    return {
      totalTokensToday,
      activeAgents,
      totalTasks: Number(raw.totalTasks ?? 0),
      successRate: Number(raw.successRate ?? 1),
      hourlySeries: Array.isArray(raw.hourlySeries)
        ? (raw.hourlySeries as Array<{ hour: string; tokens: number }>)
        : undefined,
    };
  },
  getTelemetryActivations: () =>
    requestJson<{ activations: ActivationLogRecord[] }>('/api/telemetry/activations'),
  getTasks: () => requestJson<{ tasks: Array<Record<string, unknown>> }>('/api/tasks'),
  getDepot: () => requestJson<{ artifacts: Array<Record<string, unknown>> }>('/api/depot'),
  getConcierge: () => requestJson<{ items: Array<Record<string, unknown>> }>('/api/concierge'),
  createConcierge: (body: {
    title: string;
    category: string;
    calendarType: 'SOLAR' | 'LUNAR';
    lunarMonth?: number;
    lunarDay?: number;
  }) =>
    requestJson<{ item: Record<string, unknown> }>('/api/concierge', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateConcierge: (itemId: string, body: { status?: string }) =>
    requestJson<{ item: Record<string, unknown> }>(
      `/api/concierge/${encodeURIComponent(itemId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    ),
  cleanupDepot: () =>
    requestJson<{ ok: boolean; removed?: number }>('/api/depot/cleanup', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /*
   * Backup export/restore, matching the server's actual contract.
   *
   * Export returns the whole bundle as base64 (`bundleBase64`), not a path: the
   * archive is built in one call so nothing has to sit on the server waiting to
   * be picked up. The browser saves it as a download, and `archivePath` in the
   * result is the file name to show — the field the panel already reads.
   * Restore takes that base64 back; a server-side path is not accepted and must
   * not be (that would be an arbitrary-file-read primitive).
   */
  exportBackup: async (transferPassphrase: string) => {
    const res = await requestJson<{
      ok: boolean;
      fileName: string;
      byteSize: number;
      sha256: string;
      bundleBase64: string;
      pgDumpIncluded?: boolean;
      transferVaultIncluded?: boolean;
      entries?: string[];
    }>('/api/backup/export', {
      method: 'POST',
      body: JSON.stringify({ transferPassphrase }),
    });
    try {
      const binary = atob(res.bundleBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/gzip' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = res.fileName;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch {
      // The download is a convenience; the caller still gets the metadata.
    }
    return {
      ok: res.ok,
      archivePath: res.fileName,
      byteSize: res.byteSize,
      sha256: res.sha256,
      bundleBase64: res.bundleBase64,
    };
  },
  restoreBackup: (transferPassphrase: string, bundleBase64: string) =>
    requestJson<{ ok: boolean; pgRestore?: string; configRestored?: boolean }>(
      '/api/backup/restore',
      {
        method: 'POST',
        body: JSON.stringify({ transferPassphrase, bundleBase64: bundleBase64.trim() }),
      },
    ),

  dispatchMechanicHeal: (healActionId: string) =>
    requestJson<{ ok: boolean; message?: string }>('/api/foundry/wish', {
      method: 'POST',
      body: JSON.stringify({ wishText: `自动巡检并自愈异常 [${healActionId}]` }),
    }),
};

// The socket client moved to ./ws-client (tail: line-count rail). Re-exported
// here so `import { TownWsClient } from './api/client'` keeps working.
export { TownWsClient } from './ws-client';
export type { TownWsClientOptions } from './ws-client';
