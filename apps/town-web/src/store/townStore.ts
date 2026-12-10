import { create } from 'zustand';
import { alertMessage, isBlockingAlert, isToastAlert } from './toast-alerts.js';
import { useVaultIntake } from './vaultIntakeStore.js';
import { abortAgentExecution as abortAgentExecutionImpl, abortChatPatch } from './agent-abort.js';
import type { AutonomyMode, ChatMode, LeasePlane } from '@ai-town/shared-types';
import { townApi } from '../api/client';
import { DEFAULT_AGENTS, DEFAULT_ZONES } from '../scene3d/townLayout';
import type { ChatContextPreview } from './chat-context-preview.js';
import { hourOfDay, seasonOfMonth } from '../world/sunPath';
import { coerceWeather } from '../world/worldResolve';
import type { SeasonKey, WeatherKey, WeatherReport } from '../world/worldTypes';
import type {
  ActiveBridge,
  AgentChatMessage,
  BootstrapStatus,
  CyberpulseItem,
  HostDoctorReport,
  MatrixLine,
  OrbEvent,
  OrbEventType,
  QuotaLedgerRecord,
  TownAgent,
  TownToast,
  TownUser,
  TownZone,
  WsFrameEnvelope,
} from '../types/town';

const MAX_MATRIX_LINES = 160;
const DRAFT_PREFIX = 'ai_town_chat_draft_';

export type InspectorTarget =
  | { kind: 'zone'; zoneId: string }
  | { kind: 'agent'; agentId: string }
  | null;

export type HudPanelKind = 'none' | 'telemetry' | 'minimap' | 'settings' | 'approvals' | 'foundry';

export interface AgentChatBucket {
  messages: AgentChatMessage[];
  hasMore: boolean;
  loading: boolean;
  loadingOlder: boolean;
  sending: boolean;
  streamingText: string;
  stageText: string;
  mode: ChatMode;
}

const DEFAULT_CHAT_BUCKET: AgentChatBucket = {
  messages: [],
  hasMore: false,
  loading: false,
  loadingOlder: false,
  sending: false,
  streamingText: '',
  stageText: '',
  mode: 'SIDEBAND',
};

function loadDraftFromStorage(agentId: string): string {
  try {
    return window.localStorage.getItem(`${DRAFT_PREFIX}${agentId}`) ?? '';
  } catch {
    return '';
  }
}

function saveDraftToStorage(agentId: string, text: string): void {
  try {
    if (text.length === 0) {
      window.localStorage.removeItem(`${DRAFT_PREFIX}${agentId}`);
    } else {
      window.localStorage.setItem(`${DRAFT_PREFIX}${agentId}`, text);
    }
  } catch {
    // Ignore storage quota errors
  }
}

export interface TownStoreState {
  authUser: TownUser | null;
  authRequired: boolean;
  /**
   * Whether the session state has been established at all.
   *
   * `authRequired` cannot express "not yet known": it is `false` before the
   * first request returns, so a page opened without a session would render the
   * town — including placeholder zones and agents — until a later 401 flipped
   * the flag and a login dialog appeared over the already-painted scene. The
   * gate reads this flag first and shows the login screen until the server has
   * actually answered.
   */
  authChecked: boolean;
  wsConnected: boolean;
  bootstrapStatus: BootstrapStatus | null;
  hostDoctor: HostDoctorReport | null;
  autonomyMode: AutonomyMode;
  emergencyStopped: boolean;
  configs: Record<string, unknown>;
  zones: TownZone[];
  agents: TownAgent[];
  activeBridges: ActiveBridge[];
  orbEvents: OrbEvent[];
  quotaLedgers: QuotaLedgerRecord[];
  cyberpulseLines: MatrixLine[];
  agentPulses: Record<string, CyberpulseItem>;
  circuitTraffic: Record<string, number>;
  pulseMode: 'full' | 'minimal';
  /* ---- the world: hour, weather, season, wind ---- */
  /**
   * Fractional hour of the day the town is lit with.
   *
   * When `followClock` is on this is overwritten by the real local time every few seconds; when
   * it is off the hour is whatever the user set. It is stored as a number rather than as one of
   * four presets because the sun moves continuously now, and "sunset" is a moment rather than a
   * mode.
   */
  hour: number;
  /** Whether the hour follows the real local clock. */
  followClock: boolean;
  weather: WeatherKey;
  season: SeasonKey;
  /** 0..1. Null means "whatever the weather implies". */
  windOverride: number | null;
  /** The last reading from a live weather provider, if one is configured. */
  weatherReport: WeatherReport | null;
  /** Whether the weather follows the live provider. Off until one is configured. */
  followWeather: boolean;
  matrixOpen: boolean;
  activeInspectorTarget: InspectorTarget;
  activeHudPanel: HudPanelKind;
  cameraFocusTarget: [number, number, number] | null;
  screenFrames: Record<string, { mime: string; src: string; reticle?: { x: number; y: number } }>;
  chatByAgent: Record<string, AgentChatBucket>;
  draftByAgent: Record<string, string>;
  toasts: TownToast[];

  setAuthUser: (user: TownUser | null) => void;
  setAuthRequired: (required: boolean) => void;
  markAuthChecked: () => void;
  setWsConnected: (connected: boolean) => void;
  setBootstrapStatus: (status: BootstrapStatus | null) => void;
  setHostDoctor: (report: HostDoctorReport | null) => void;
  setPulseMode: (mode: 'full' | 'minimal') => void;
  setHour: (hour: number) => void;
  setFollowClock: (on: boolean) => void;
  setWeather: (weather: WeatherKey) => void;
  setSeason: (season: SeasonKey) => void;
  setWindOverride: (wind: number | null) => void;
  setFollowWeather: (on: boolean) => void;
  /** Pull the live weather once. Resolves to the report, or null when no provider is configured. */
  refreshWeather: () => Promise<WeatherReport | null>;
  setMatrixOpen: (open: boolean) => void;
  setInspectorTarget: (target: InspectorTarget) => void;
  setHudPanel: (panel: HudPanelKind) => void;
  focusZoneCamera: (zoneId: string) => void;
  clearCameraFocus: () => void;
  addToast: (toast: Omit<TownToast, 'id' | 'createdAt'>) => void;
  dismissToast: (id: string) => void;

  hydrateInitialState: () => Promise<void>;
  refreshZonesAndAgents: () => Promise<void>;
  toggleAutonomyMode: (mode: AutonomyMode) => Promise<void>;
  toggleEmergencyStop: () => Promise<void>;

  openAgentChat: (agentId: string) => Promise<void>;
  loadOlderMessages: (agentId: string) => Promise<number>;
  setAgentChatMode: (agentId: string, mode: ChatMode) => void;
  setDraft: (agentId: string, text: string) => void;
  sendChatMessage: (
    agentId: string,
    content: string,
    attachments?: Array<{ name: string; mime?: string; dataBase64?: string; uri?: string }>,
  ) => Promise<ChatContextPreview | null>;
  abortAgentExecution: (agentId: string) => Promise<void>;

  applyWsFrame: (frame: WsFrameEnvelope) => void;
  pruneExpiredVisuals: () => void;
}

export const useTownStore = create<TownStoreState>((set, get) => ({
  authUser: null,
  authRequired: false,
  authChecked: false,
  wsConnected: false,
  bootstrapStatus: null,
  hostDoctor: null,
  autonomyMode: 'FULL_OPEN_SANDBOX',
  emergencyStopped: false,
  configs: {},
  zones: DEFAULT_ZONES,
  agents: DEFAULT_AGENTS,
  activeBridges: [],
  orbEvents: [],
  quotaLedgers: [],
  cyberpulseLines: [],
  agentPulses: {},
  circuitTraffic: {},
  pulseMode: 'full',
  // Start at the real local hour and the real season, so the town is lit by the actual time of
  // day the first time it is opened rather than by a hard-coded afternoon.
  hour: typeof Date === 'undefined' ? 13 : hourOfDay(new Date()),
  followClock: true,
  weather: 'clear',
  season: typeof Date === 'undefined' ? 'summer' : seasonOfMonth(new Date().getMonth()),
  windOverride: null,
  weatherReport: null,
  followWeather: false,
  matrixOpen: false,
  activeInspectorTarget: null,
  activeHudPanel: 'none',
  cameraFocusTarget: null,
  screenFrames: {},
  chatByAgent: {},
  draftByAgent: {},
  toasts: [],

  setAuthUser: (user) => set({ authUser: user, authRequired: user === null, authChecked: true }),
  setAuthRequired: (required) => set({ authRequired: required }),
  markAuthChecked: () => set({ authChecked: true }),
  setWsConnected: (connected) => set({ wsConnected: connected }),
  setBootstrapStatus: (status) => set({ bootstrapStatus: status }),
  setHostDoctor: (report) => set({ hostDoctor: report }),
  setPulseMode: (mode) => set({ pulseMode: mode }),

  setHour: (hour) => set({ hour: ((hour % 24) + 24) % 24 }),

  setFollowClock: (on) =>
    // Turning the clock back on snaps the hour to now, so there is no dead time where the town
    // sits at a stale hour while the clock is supposedly live.
    set(on ? { followClock: true, hour: hourOfDay(new Date()) } : { followClock: false }),

  setWeather: (weather) =>
    set((s) => ({ weather: coerceWeather(weather, s.season) })),

  setSeason: (season) =>
    // Snow in high summer is not something the world can do, so the weather is corrected too.
    set((s) => ({ season, weather: coerceWeather(s.weather, season) })),

  setWindOverride: (wind) => set({ windOverride: wind }),

  setFollowWeather: (on) => set({ followWeather: on }),

  refreshWeather: async () => {
    try {
      const report = await townApi.getWorldWeather();
      set((s) => ({
        weatherReport: report,
        // Only take the reading when it is live: a stale provider answer must not silently
        // override what the user picked.
        ...(s.followWeather && report
          ? { weather: coerceWeather(report.weather, s.season) }
          : {}),
      }));
      return report;
    } catch {
      // A provider outage is not worth a toast. The town keeps the weather it has.
      return null;
    }
  },
  setMatrixOpen: (open) => set({ matrixOpen: open }),
  setInspectorTarget: (target) => set({ activeInspectorTarget: target }),
  setHudPanel: (panel) => set({ activeHudPanel: panel }),
  clearCameraFocus: () => set({ cameraFocusTarget: null }),

  focusZoneCamera: (zoneId) => {
    const z = get().zones.find((item) => item.zone_id === zoneId);
    if (z) {
      set({ cameraFocusTarget: [z.grid_x, 0, z.grid_z] });
    }
  },

  addToast: (toast) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({
      toasts: [...s.toasts.slice(-4), { ...toast, id, createdAt: Date.now() }],
    }));
  },

  dismissToast: (id) => {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  hydrateInitialState: async () => {
    try {
      const bs = await townApi.getBootstrapStatus();
      set({ bootstrapStatus: bs });
    } catch {
      // Backend may be offline in pure UI preview mode
    }

    try {
      const doctor = await townApi.getHostDoctor();
      set({ hostDoctor: doctor });
    } catch {
      // Ignore if unauthenticated or offline
    }

    try {
      const [cfgRes, zonesRes, agentsRes, quotaRes] = await Promise.all([
        townApi.getConfig(),
        townApi.getZones(),
        townApi.getAgents(),
        townApi.getQuotaLedgers(),
      ]);
      const modeVal = cfgRes.configs['global.autonomy_mode'];
      const mode: AutonomyMode =
        modeVal === 'BALANCED_GUARDED' || modeVal === 'STRICT_SUPERVISED'
          ? modeVal
          : 'FULL_OPEN_SANDBOX';
      set({
        configs: cfgRes.configs,
        autonomyMode: mode,
        zones: zonesRes.zones.length > 0 ? zonesRes.zones : DEFAULT_ZONES,
        agents: agentsRes.agents.length > 0 ? agentsRes.agents : DEFAULT_AGENTS,
        quotaLedgers: quotaRes.ledgers,
        authRequired: false,
        // The town data only loads for an authenticated caller, so reaching
        // this branch is itself proof that the session is valid.
        authChecked: true,
      });
    } catch (err) {
      const status = typeof err === 'object' && err !== null && 'status' in err ? (err as { status: number }).status : 0;
      if (status === 401) {
        set({ authRequired: true, authChecked: true });
      } else {
        // Backend unreachable: the session state is unknown, not granted. Mark
        // it checked so a down or misrouted backend shows a diagnosable error
        // instead of an endless spinner, but keep authRequired as it was so a
        // stale session is not silently treated as fresh.
        set({ authChecked: true });
      }
    }
  },

  refreshZonesAndAgents: async () => {
    try {
      const [zonesRes, agentsRes, quotaRes] = await Promise.all([
        townApi.getZones(),
        townApi.getAgents(),
        townApi.getQuotaLedgers(),
      ]);
      set({
        zones: zonesRes.zones.length > 0 ? zonesRes.zones : get().zones,
        agents: agentsRes.agents.length > 0 ? agentsRes.agents : get().agents,
        quotaLedgers: quotaRes.ledgers,
      });
    } catch {
      // Keep current snapshot
    }
  },

  toggleAutonomyMode: async (mode) => {
    const prev = get().autonomyMode;
    set({ autonomyMode: mode });
    try {
      await townApi.setAutonomyMode(mode);
      get().addToast({ title: '自治模式已切换', message: `当前档位：${mode}`, level: 'info' });
    } catch (err) {
      set({ autonomyMode: prev });
      get().addToast({
        title: '切换自治模式失败',
        message: err instanceof Error ? err.message : '请求失败',
        level: 'error',
        healActionId: 'config.autonomy_mode',
      });
    }
  },

  toggleEmergencyStop: async () => {
    const currentlyStopped = get().emergencyStopped;
    try {
      if (currentlyStopped) {
        await townApi.resumeTown();
        set({ emergencyStopped: false });
        get().addToast({ title: '全镇已恢复运行', message: '所有排班与任务调度已解除急停', level: 'info' });
      } else {
        await townApi.emergencyStop();
        set({ emergencyStopped: true });
        get().addToast({ title: '全镇急停生效', message: '已中止活跃执行与调度推进', level: 'warning' });
      }
    } catch (err) {
      get().addToast({
        title: '急停切换失败',
        message: err instanceof Error ? err.message : '操作失败',
        level: 'error',
        healActionId: 'town.emergency_stop',
      });
    }
  },

  openAgentChat: async (agentId) => {
    const existingDraft = get().draftByAgent[agentId] ?? loadDraftFromStorage(agentId);
    set((s) => ({
      activeInspectorTarget: { kind: 'agent', agentId },
      draftByAgent: { ...s.draftByAgent, [agentId]: existingDraft },
      chatByAgent: {
        ...s.chatByAgent,
        [agentId]: {
          ...(s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET),
          loading: true,
        },
      },
    }));

    try {
      const res = await townApi.getAgentMessages(agentId, 15);
      const ordered = [...res.messages].sort((a, b) => a.message_seq - b.message_seq);
      set((s) => ({
        chatByAgent: {
          ...s.chatByAgent,
          [agentId]: {
            ...(s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET),
            messages: ordered,
            hasMore: res.hasMore,
            loading: false,
          },
        },
      }));
    } catch (err) {
      set((s) => ({
        chatByAgent: {
          ...s.chatByAgent,
          [agentId]: {
            ...(s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET),
            loading: false,
          },
        },
      }));
      get().addToast({
        title: '拉取对话记录失败',
        message: err instanceof Error ? err.message : '请检查后端连接',
        level: 'error',
        healActionId: `chat.load.${agentId}`,
      });
    }
  },

  loadOlderMessages: async (agentId) => {
    const bucket = get().chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET;
    if (bucket.loadingOlder || bucket.messages.length === 0) return 0;
    const earliestSeq = bucket.messages[0]?.message_seq;
    if (earliestSeq === undefined) return 0;

    set((s) => ({
      chatByAgent: {
        ...s.chatByAgent,
        [agentId]: { ...bucket, loadingOlder: true },
      },
    }));

    try {
      const res = await townApi.getAgentMessages(agentId, 20, earliestSeq);
      const olderSorted = [...res.messages].sort((a, b) => a.message_seq - b.message_seq);
      set((s) => {
        const cur = s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET;
        const existingSeqs = new Set(cur.messages.map((m) => m.message_seq));
        const uniqueOlder = olderSorted.filter((m) => !existingSeqs.has(m.message_seq));
        return {
          chatByAgent: {
            ...s.chatByAgent,
            [agentId]: {
              ...cur,
              messages: [...uniqueOlder, ...cur.messages],
              hasMore: res.hasMore,
              loadingOlder: false,
            },
          },
        };
      });
      return olderSorted.length;
    } catch {
      set((s) => ({
        chatByAgent: {
          ...s.chatByAgent,
          [agentId]: { ...(s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET), loadingOlder: false },
        },
      }));
      return 0;
    }
  },

  setAgentChatMode: (agentId, mode) => {
    set((s) => ({
      chatByAgent: {
        ...s.chatByAgent,
        [agentId]: { ...(s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET), mode },
      },
    }));
  },

  setDraft: (agentId, text) => {
    saveDraftToStorage(agentId, text);
    set((s) => ({
      draftByAgent: { ...s.draftByAgent, [agentId]: text },
    }));
  },

  sendChatMessage: async (agentId, content, attachments) => {
    const bucket = get().chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET;
    const optimisticSeq = Date.now();
    const optimisticMsg: AgentChatMessage = {
      message_seq: optimisticSeq,
      agent_id: agentId,
      sender_type: 'USER',
      chat_mode: bucket.mode,
      content,
      attachments_json: (attachments ?? []).map((a) => ({
        name: a.name,
        uri: a.uri ?? 'depot://pending',
        mime: a.mime,
      })),
      tokens_used: 0,
      created_at: new Date().toISOString(),
    };

    get().setDraft(agentId, '');
    set((s) => ({
      chatByAgent: {
        ...s.chatByAgent,
        [agentId]: {
          ...bucket,
          sending: true,
          streamingText: '',
          stageText: bucket.mode === 'SIDEBAND' ? '正在读取只读快照秒回通道…' : '已下达纠偏指令，排队推进中…',
          messages: [...bucket.messages, optimisticMsg],
        },
      },
    }));

    try {
      const res = await townApi.sendAgentMessage(agentId, {
        content,
        chatMode: bucket.mode,
        attachments,
      });
      set((s) => {
        const cur = s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET;
        const filtered = cur.messages.filter((m) => m.message_seq !== optimisticSeq);
        const nextMsgs = [...filtered];
        if (res.userMessage) nextMsgs.push(res.userMessage);
        else nextMsgs.push(optimisticMsg);
        if (res.replyMessage) nextMsgs.push(res.replyMessage);
        return {
          chatByAgent: {
            ...s.chatByAgent,
            [agentId]: {
              ...cur,
              sending: false,
              streamingText: '',
              stageText: '',
              messages: nextMsgs,
            },
          },
        };      });
      return res.contextPreview ?? null;
    } catch (err) {
      set((s) => {
        const cur = s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET;
        return {
          chatByAgent: {
            ...s.chatByAgent,
            [agentId]: { ...cur, sending: false, stageText: '发送失败，请重试' },
          },
        };
      });
      get().addToast({
        title: '对话发送失败',
        message: err instanceof Error ? err.message : '发送失败',
        level: 'error',
        healActionId: `chat.send.${agentId}`,
      });
      return null;
    }
  },

  abortAgentExecution: (agentId) =>
    abortAgentExecutionImpl(
      {
        markChatStopped: (id, t) => set((s) => ({ chatByAgent: abortChatPatch(s.chatByAgent, id, t, DEFAULT_CHAT_BUCKET) })),
        toast: (toast) => get().addToast(toast),
      },
      agentId,
    ),

  applyWsFrame: (frame) => {
    const p = frame.payload;
    if (frame.channel === 'town.visual.stream') {
      if (frame.type === 'WORLD_SNAPSHOT') {
        const nextZones = Array.isArray(p.zones) ? (p.zones as TownZone[]) : null;
        const nextAgents = Array.isArray(p.agents) ? (p.agents as TownAgent[]) : null;
        const nextBridges = Array.isArray(p.bridges) ? (p.bridges as ActiveBridge[]) : null;
        set((s) => ({
          zones: nextZones && nextZones.length > 0 ? nextZones : s.zones,
          agents: nextAgents && nextAgents.length > 0 ? nextAgents : s.agents,
          activeBridges: nextBridges ?? s.activeBridges,
          // Only local presses were known: a stop from another device left the HUD wrong.
          ...(typeof p.emergencyStopped === 'boolean' ? { emergencyStopped: p.emergencyStopped } : {}),
        }));
      } else if (frame.type === 'SESSION_CONNECTING' || frame.type === 'SESSION_CONNECTED') {
        const agentId = String(p.agentId ?? '');
        const fromZoneId = String(p.fromZoneId ?? 'zone.citadel');
        const toZoneId = String(p.toZoneId ?? 'zone.citadel');
        const plane = (p.plane === 'INSPECTION' ? 'INSPECTION' : 'ACTION') as LeasePlane;
        const bridgeColor = String(p.bridgeColor ?? (plane === 'INSPECTION' ? '#22d3ee' : '#38bdf8'));
        set((s) => ({
          activeBridges: [
            ...s.activeBridges.filter((b) => b.agentId !== agentId),
            {
              id: `${agentId}-${toZoneId}`,
              agentId,
              fromZoneId,
              toZoneId,
              plane,
              bridgeColor,
              createdAt: Date.now(),
            },
          ],
        }));
      } else if (frame.type === 'SESSION_DISCONNECTED') {
        const agentId = String(p.agentId ?? '');
        set((s) => ({
          activeBridges: s.activeBridges.filter((b) => b.agentId !== agentId),
        }));
      } else if (frame.type === 'ENERGY_ORB_FIRED') {
        const orbType = String(p.orbType ?? 'TOOL_CALL') as OrbEventType;
        const orb: OrbEvent = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          orbType,
          fromZoneId: String(p.fromZoneId ?? 'zone.citadel'),
          toZoneId: String(p.toZoneId ?? 'zone.depot'),
          label: String(p.label ?? ''),
          createdAt: Date.now(),
        };
        set((s) => ({ orbEvents: [...s.orbEvents.slice(-24), orb] }));
      } else if (frame.type === 'AGENT_STATE_CHANGED') {
        const agentId = String(p.agentId ?? '');
        set((s) => ({
          agents: s.agents.map((a) =>
            a.agent_id === agentId
              ? {
                  ...a,
                  lifecycle_state: (p.lifecycleState as TownAgent['lifecycle_state']) ?? a.lifecycle_state,
                  current_zone_id: typeof p.currentZoneId === 'string' ? p.currentZoneId : a.current_zone_id,
                  waiting_for_zone_id:
                    p.waitingForZoneId === undefined ? a.waiting_for_zone_id : (p.waitingForZoneId as string | null),
                }
              : a,
          ),
        }));
      } else if (frame.type === 'ZONE_REGISTERED' && p.zone) {
        const newZone = p.zone as TownZone;
        set((s) => ({
          zones: [...s.zones.filter((z) => z.zone_id !== newZone.zone_id), newZone],
        }));
      } else if (frame.type === 'ZONE_PROGRESS_UPDATED') {
        const zoneId = String(p.zoneId ?? '');
        const progress = typeof p.progress === 'number' ? p.progress : undefined;
        const runtimeStatus = typeof p.runtimeStatus === 'string' ? p.runtimeStatus : undefined;
        set((s) => ({
          zones: s.zones.map((z) =>
            z.zone_id === zoneId
              ? {
                  ...z,
                  async_progress: progress ?? z.async_progress,
                  runtime_status: (runtimeStatus as TownZone['runtime_status']) ?? z.runtime_status,
                }
              : z,
          ),
        }));
      }
      return;
    }

    if (frame.channel === 'town.cyberpulse.stream') {
      if (frame.type === 'THINKING_PULSE_BATCH' && Array.isArray(p.items)) {
        const now = Date.now();
        const updates: Record<string, CyberpulseItem> = {};
        for (const raw of p.items as Array<Record<string, unknown>>) {
          const agentId = String(raw.agentId ?? '');
          if (!agentId) continue;
          updates[agentId] = {
            agentId,
            zoneId: String(raw.zoneId ?? ''),
            stageText: String(raw.stageText ?? '思考脉冲中…'),
            reasoningTokensDelta: Number(raw.reasoningTokensDelta ?? 0),
            rateTps: Number(raw.rateTps ?? 0),
            updatedAt: now,
          };
        }
        set((s) => ({ agentPulses: { ...s.agentPulses, ...updates } }));
      } else if (frame.type === 'CIRCUIT_TRAFFIC' && Array.isArray(p.roads)) {
        const nextTraffic: Record<string, number> = {};
        for (const r of p.roads as Array<Record<string, unknown>>) {
          if (typeof r.roadKey === 'string') {
            nextTraffic[r.roadKey] = Number(r.intensity ?? 0);
          }
        }
        set({ circuitTraffic: nextTraffic });
      } else if (frame.type === 'MATRIX_STREAM_BATCH' && Array.isArray(p.lines)) {
        const incoming: MatrixLine[] = (p.lines as Array<Record<string, unknown>>).map((l, idx) => ({
          id: `${frame.seq}-${idx}-${Date.now()}`,
          lane: l.lane === 'CODE_FLOW' ? 'CODE_FLOW' : 'KERNEL',
          level: String(l.level ?? 'INFO'),
          text: String(l.text ?? ''),
          ts: frame.ts,
        }));
        set((s) => ({
          cyberpulseLines: [...s.cyberpulseLines, ...incoming].slice(-MAX_MATRIX_LINES),
        }));
      }
      return;
    }

    if (frame.channel === 'town.chat.stream') {
      const agentId = String(p.agentId ?? '');
      if (!agentId) return;
      set((s) => {
        const cur = s.chatByAgent[agentId] ?? DEFAULT_CHAT_BUCKET;
        if (frame.type === 'CHAT_STAGE') {
          return {
            chatByAgent: {
              ...s.chatByAgent,
              [agentId]: { ...cur, stageText: String(p.stageText ?? '') },
            },
          };
        }
        if (frame.type === 'CHAT_DELTA') {
          return {
            chatByAgent: {
              ...s.chatByAgent,
              [agentId]: { ...cur, sending: true, streamingText: cur.streamingText + String(p.delta ?? '') },
            },
          };
        }
        if (frame.type === 'CHAT_DONE') {
          const msg = p.message as AgentChatMessage | undefined;
          const nextMsgs = msg && !cur.messages.some((m) => m.message_seq === msg.message_seq)
            ? [...cur.messages, msg]
            : cur.messages;
          return {
            chatByAgent: {
              ...s.chatByAgent,
              [agentId]: { ...cur, sending: false, streamingText: '', stageText: '', messages: nextMsgs },
            },
          };
        }
        return s;
      });
      return;
    }

    if (frame.channel === 'town.alert.stream') {
      // A toast cannot take input; a build parked on a missing secret needs the value.
      if (frame.type === 'VAULT_SECRET_REQUIRED') {
        useVaultIntake.getState().request({
          approvalId: p['approvalId'],
          zoneId: p['zoneId'],
          aliases: p['aliases'],
          summary: p['summary'],
        });
        return;
      }
      if (isToastAlert(frame.type)) {
        get().addToast({
          title: String(p.title ?? frame.type),
          message: alertMessage(p),
          level: isBlockingAlert(frame.type) ? 'error' : 'warning',
          healActionId: typeof p.healActionId === 'string' ? p.healActionId : undefined,
        });
      }
      return;
    }

    if (frame.channel === 'town.screen.stream' && frame.type === 'SCREEN_FRAME') {
      const zoneId = String(p.zoneId ?? '');
      const mime = String(p.mime ?? 'image/png');
      const raw = String(p.base64OrUrl ?? '');
      const src = raw.startsWith('data:image/') || raw.startsWith('/api/') ? raw : `data:${mime};base64,${raw}`;
      const reticle = p.clickReticle as { x: number; y: number } | undefined;
      if (zoneId) {
        set((s) => ({
          screenFrames: { ...s.screenFrames, [zoneId]: { mime, src, reticle } },
        }));
      }
    }
  },

  pruneExpiredVisuals: () => {
    const now = Date.now();
    set((s) => ({
      orbEvents: s.orbEvents.filter((o) => now - o.createdAt < 4500),
      toasts: s.toasts.filter((t) => now - t.createdAt < 12000),
    }));
  },
}));
