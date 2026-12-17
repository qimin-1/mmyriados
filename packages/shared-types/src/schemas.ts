import { z } from 'zod';
import {
  AdapterTypeSchema,
  AutonomyModeSchema,
  LifecycleModeSchema,
  ThinkingCapabilitySchema,
  ThinkingGearSchema,
  ZoneCategorySchema,
} from './enums.js';

export const ZoneManifestSchema = z.object({
  zone_id: z.string().regex(/^zone\.[a-z0-9_]+$|^zone-ext-[a-z0-9-]+$/),
  display_name: z.string().min(1).max(128),
  category: ZoneCategorySchema,
  adapter_type: AdapterTypeSchema,
  autonomy_override: AutonomyModeSchema.nullable().optional(),
  lifecycle_mode: LifecycleModeSchema.default('WARM_STANDBY'),
  max_action_slots: z.number().int().min(1).max(32).default(1),
  lease_ttl_sec: z.number().int().min(30).max(3600).default(180),
  idle_sleep_sec: z.number().int().min(30).max(86400).default(600),
  has_gui_screen: z.boolean().default(false),
  allowed_secret_aliases: z.array(z.string()).default([]),
  entrypoint: z
    .object({
      bin: z.string().min(1),
      args: z.array(z.string()).default([]),
      health_path: z.string().optional(),
    })
    .optional(),
});
export type ZoneManifest = z.infer<typeof ZoneManifestSchema>;

export const UiWidgetKindSchema = z.enum([
  'building_3d_spec',
  'kpi_stat_cards',
  'slot_and_timer_bar',
  'cyber_flow_monitor',
  'artifact_preview_grid',
  'structured_data_table',
  'quick_action_buttons',
  'zone_config_panel',
  'live_screen_mirror',
]);
export type UiWidgetKind = z.infer<typeof UiWidgetKindSchema>;

export const ZoneUiSchema = z.object({
  schema_version: z.literal('1.0').default('1.0'),
  building_style: z
    .object({
      silhouette: z.enum(['citadel', 'radar', 'archive', 'library', 'vault', 'depot', 'foundry', 'spire', 'nexus', 'module']).default('module'),
      accent_hex: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#38bdf8'),
      height_units: z.number().min(1).max(12).default(3),
    })
    .default({}),
  widgets: z
    .array(
      z.object({
        id: z.string().min(1),
        kind: UiWidgetKindSchema,
        title: z.string().min(1),
        data_source: z.string().optional(),
        config: z.record(z.unknown()).default({}),
      }),
    )
    .default([]),
});
export type ZoneUiSpec = z.infer<typeof ZoneUiSchema>;

export const ThinkingProfileSchema = z.object({
  thinking_capability: ThinkingCapabilitySchema,
  supported_thinking_gears: z.array(ThinkingGearSchema),
  preserve_reasoning_field: z.boolean().default(true),
});
export type ThinkingProfile = z.infer<typeof ThinkingProfileSchema>;

export const WsChannelSchema = z.enum([
  'town.visual.stream',
  'town.cyberpulse.stream',
  'town.chat.stream',
  'town.alert.stream',
  'town.work.stream',
  'town.screen.stream',
]);
export type WsChannel = z.infer<typeof WsChannelSchema>;

export const WsEnvelopeSchema = z.object({
  channel: WsChannelSchema,
  type: z.string().min(1),
  ts: z.string(),
  seq: z.number().int().nonnegative(),
  payload: z.record(z.unknown()),
});
export type WsEnvelope = z.infer<typeof WsEnvelopeSchema>;

const edgeEnvelopeFields = {
  v: z.number().int().optional(),
  instanceId: z.string().optional(),
  bootId: z.string().optional(),
  seq: z.number().int().nonnegative().optional(),
  eventKey: z.string().optional(),
};

export const EdgeFrameSchema = z.discriminatedUnion('type', [
  z.object({
    ...edgeEnvelopeFields,
    type: z.literal('EDGE_HELLO'),
    deviceId: z.string(),
    deviceType: z.enum(['ANDROID_PIXEL_APP', 'LINUX_DAEMON', 'WIN_DAEMON', 'HOME_ASSISTANT']),
    version: z.string(),
    capabilities: z.array(z.string()),
    permissionHealth: z.record(z.boolean()).optional(),
  }),
  z.object({
    ...edgeEnvelopeFields,
    type: z.literal('EDGE_TELEMETRY'),
    deviceId: z.string(),
    cpuPercent: z.number().optional(),
    memoryUsedRatio: z.number().optional(),
    batteryPercent: z.number().optional(),
    diskUsedRatio: z.number().optional(),
    occurredAt: z.string(),
  }),
  z.object({
    ...edgeEnvelopeFields,
    type: z.literal('EDGE_EVENT'),
    deviceId: z.string().optional(),
    idempotencyId: z.string(),
    category: z.enum(['SMS', 'SMS_NOTICE', 'APP_NOTIFY', 'SENSOR', 'LOCAL_STATUS']),
    sender: z.string(),
    text: z.string(),
    occurredAt: z.string(),
  }),
  z.object({
    ...edgeEnvelopeFields,
    type: z.literal('EDGE_CMD_RES'),
    requestId: z.string(),
    ok: z.boolean(),
    output: z.unknown().optional(),
    error: z.string().optional(),
  }),
  z.object({
    ...edgeEnvelopeFields,
    type: z.literal('EDGE_JOB_PROGRESS'),
    commandId: z.string().optional(),
    requestId: z.string().optional(),
    progress: z.number().min(0).max(100),
    stage: z.string().optional(),
  }),
  z.object({
    ...edgeEnvelopeFields,
    type: z.literal('ASSIST_REQUEST'),
    handoffId: z.string().optional(),
    taskId: z.string().optional(),
    reason: z.string(),
  }),
  z.object({
    ...edgeEnvelopeFields,
    type: z.literal('ASSIST_RESULT'),
    handoffId: z.string().optional(),
    taskId: z.string().optional(),
    outcome: z.string(),
    approved: z.boolean().optional(),
  }),
]);
export type EdgeFrame = z.infer<typeof EdgeFrameSchema>;

export interface CodingDriverSessionConfig {
  readonly sessionId: string;
  readonly workdir: string;
  readonly proxyBaseUrl: string;
  readonly proxyToken: string;
  readonly modelName: string;
  readonly env: Record<string, string>;
  readonly timeoutMs?: number;
}

export interface CodingStreamEvent {
  readonly type: string;
  readonly text?: string;
  readonly data?: Record<string, unknown>;
}

/** Thin 4-method coding-driver port (default adapter: PiRpcCodingDriver). */
export interface CodingDriverPort {
  readonly driverName: string;
  startSession(config: CodingDriverSessionConfig): Promise<void>;
  sendPrompt(prompt: string): Promise<{ ok: boolean; summary: string }>;
  onStreamEvent(listener: (event: CodingStreamEvent) => void): () => void;
  abort(): Promise<void>;
}

export interface ZoneToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface MunicipalZonePlugin {
  readonly zoneId: string;
  readonly displayName: string;
  readonly gridX: number;
  readonly gridZ: number;
  readonly manifest: ZoneManifest;
  readonly uiSchema: ZoneUiSpec;
  readonly tools: readonly ZoneToolDefinition[];
}
