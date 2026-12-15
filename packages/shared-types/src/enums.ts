import { z } from 'zod';

export const AgentLifecycleStateSchema = z.enum([
  'IDLE',
  'DISPATCHED',
  'CONNECTING',
  'ACTIVE_STEP',
  'WAITING_ASYNC',
  'SUSPENDED_QUOTA',
  'SUSPENDED_APPROVAL',
  'SUSPENDED_HUMAN_ASSIST',
  'VERIFY_PENDING',
]);
export type AgentLifecycleState = z.infer<typeof AgentLifecycleStateSchema>;

export const VALID_AGENT_TRANSITIONS: Readonly<Record<AgentLifecycleState, readonly AgentLifecycleState[]>> = {
  IDLE: ['DISPATCHED'],
  DISPATCHED: ['CONNECTING', 'IDLE'],
  CONNECTING: ['ACTIVE_STEP', 'DISPATCHED', 'IDLE'],
  ACTIVE_STEP: [
    'WAITING_ASYNC',
    'SUSPENDED_QUOTA',
    'SUSPENDED_APPROVAL',
    'SUSPENDED_HUMAN_ASSIST',
    'VERIFY_PENDING',
    'CONNECTING',
    'IDLE',
  ],
  WAITING_ASYNC: ['DISPATCHED', 'IDLE'],
  SUSPENDED_QUOTA: ['DISPATCHED', 'IDLE'],
  SUSPENDED_APPROVAL: ['DISPATCHED', 'IDLE'],
  SUSPENDED_HUMAN_ASSIST: ['DISPATCHED', 'IDLE'],
  VERIFY_PENDING: ['IDLE', 'DISPATCHED'],
};

export const AgentRoleSchema = z.enum([
  'MAYOR',
  'MINISTRY_DIRECTOR',
  'ZONE_MANAGER',
  'WORKER_NPC',
  'SENTINEL',
  'CURATOR',
  'SKILL_HUNTER',
  'NEXUS_CONDUCTOR',
  'AUDITOR_MECHANIC',
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AutonomyModeSchema = z.enum([
  'FULL_OPEN_SANDBOX',
  'BALANCED_GUARDED',
  'STRICT_SUPERVISED',
]);
export type AutonomyMode = z.infer<typeof AutonomyModeSchema>;

export const QuotaThresholdStateSchema = z.enum([
  'GREEN',
  'YELLOW',
  'ORANGE_SOFT_STOP',
  'RED_LOCKED',
]);
export type QuotaThresholdState = z.infer<typeof QuotaThresholdStateSchema>;

export const ThinkingGearSchema = z.enum(['off', 'low', 'medium', 'high', 'max']);
export type ThinkingGear = z.infer<typeof ThinkingGearSchema>;

export const ThinkingCapabilitySchema = z.enum([
  'NONE',
  'ALWAYS_ON',
  'BINARY_SWITCH',
  'GEARS_SUBSET',
  'TOKEN_BUDGET',
  'AUTO_DETECT',
]);
export type ThinkingCapability = z.infer<typeof ThinkingCapabilitySchema>;

export const ProtocolTypeSchema = z.enum([
  'OPENAI_COMPAT',
  'OPENAI_RESPONSES',
  'ANTHROPIC',
  'GEMINI',
]);
export type ProtocolType = z.infer<typeof ProtocolTypeSchema>;

export const ModelKindSchema = z.enum(['CHAT', 'EMBEDDING']);
export type ModelKind = z.infer<typeof ModelKindSchema>;

export const ZoneCategorySchema = z.enum([
  'MUNICIPAL',
  'DEV_TOOL',
  'BUSINESS',
  'CREATIVE',
  'EDGE_DEVICE',
]);
export type ZoneCategory = z.infer<typeof ZoneCategorySchema>;

export const AdapterTypeSchema = z.enum([
  'INTERNAL',
  'LOCAL_CLI_PTY',
  'LOCAL_HTTP_SERVICE',
  'EDGE_NODE',
  'EXTERNAL_DOCKER',
]);
export type AdapterType = z.infer<typeof AdapterTypeSchema>;

export const LifecycleModeSchema = z.enum([
  'ALWAYS_ON',
  'WARM_STANDBY',
  'EPHEMERAL_JOB',
]);
export type LifecycleMode = z.infer<typeof LifecycleModeSchema>;

export const ZoneRuntimeStatusSchema = z.enum([
  'ONLINE',
  'SLEEPING',
  'STARTING',
  'UNHEALTHY',
  'DISABLED',
]);
export type ZoneRuntimeStatus = z.infer<typeof ZoneRuntimeStatusSchema>;

export const LeasePlaneSchema = z.enum(['ACTION', 'INSPECTION']);
export type LeasePlane = z.infer<typeof LeasePlaneSchema>;

export const LeaseModeSchema = z.enum(['ACTIVE_INTERACTIVE', 'RESERVED_BY_ASYNC_JOB']);
export type LeaseMode = z.infer<typeof LeaseModeSchema>;

export const ApprovalRiskCategorySchema = z.enum([
  'DELETE_OP',
  'MONEY_OUT',
  'NEW_ZONE_INSTALL',
  'PROD_CONFIG',
  'QUOTA_TOPUP',
  'HUMAN_SCREEN_ASSIST',
]);
export type ApprovalRiskCategory = z.infer<typeof ApprovalRiskCategorySchema>;

export const CausalDimensionSchema = z.enum([
  'INFRA',
  'WORKFLOW',
  'LIFE_EVENT',
  'GOAL_OUTCOME',
]);
export type CausalDimension = z.infer<typeof CausalDimensionSchema>;

// D30 chat_mode: SIDEBAND, TASK, GOAL, DIRECTIVE, CONFIG (V7.2 §D30).
export const ChatModeSchema = z.enum(['SIDEBAND', 'TASK', 'GOAL', 'DIRECTIVE', 'CONFIG']);
export type ChatMode = z.infer<typeof ChatModeSchema>;
