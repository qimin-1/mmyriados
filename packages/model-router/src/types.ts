import type {
  ModelKind,
  ProtocolType,
  QuotaThresholdState,
  ThinkingCapability,
  ThinkingGear,
  ThinkingProfile,
} from '@ai-town/shared-types';

/**
 * Decoupled secret resolution port so model-router does not depend directly on
 * vault-security implementation details during parallel builds or tests.
 */
export interface SecretProviderPort {
  (vaultRef: string): Promise<string>;
}

export interface UpstreamModelInfo {
  id: string;
  displayName?: string;
  contextLimit?: number;
  ownedBy?: string;
}

export interface EndpointRecord {
  endpoint_id: string;
  display_name: string;
  protocol_type: ProtocolType;
  base_url: string;
  api_key_vault_ref: string;
  available_models_cache: UpstreamModelInfo[];
  max_concurrency: number;
  stagger_jitter_ms: number;
  daily_virtual_quota: number;
  cooldown_until: Date | null;
  enabled: boolean;
  config_version: number;
  updated_at: Date;
}

export interface EndpointCreateInput {
  endpoint_id: string;
  display_name: string;
  protocol_type: ProtocolType;
  base_url: string;
  api_key_vault_ref: string;
  max_concurrency?: number;
  stagger_jitter_ms?: number;
  daily_virtual_quota?: number;
  enabled?: boolean;
}

export interface EndpointUpdateInput {
  display_name?: string;
  protocol_type?: ProtocolType;
  base_url?: string;
  api_key_vault_ref?: string;
  max_concurrency?: number;
  stagger_jitter_ms?: number;
  daily_virtual_quota?: number;
  cooldown_until?: Date | null;
  enabled?: boolean;
}

export interface ModelRecord {
  model_id: string;
  endpoint_id: string;
  model_name: string;
  model_kind: ModelKind;
  embedding_dim: number | null;
  routing_tags: string[];
  priority_weight: number;
  thinking_capability: ThinkingCapability;
  supported_thinking_gears: ThinkingGear[];
  preserve_reasoning_field: boolean;
  supports_tool_calling: boolean;
  physical_context_limit: number;
  override_thinking_level: ThinkingGear | null;
  override_context_window: number | null;
  last_latency_ms: number | null;
  last_tokens_per_sec: number | null;
  enabled: boolean;
  updated_at: Date;
}

export interface ModelCreateInput {
  model_id: string;
  endpoint_id: string;
  model_name: string;
  model_kind?: ModelKind;
  embedding_dim?: number | null;
  routing_tags?: string[];
  priority_weight?: number;
  thinking_capability?: ThinkingCapability;
  supported_thinking_gears?: ThinkingGear[];
  preserve_reasoning_field?: boolean;
  supports_tool_calling?: boolean;
  physical_context_limit?: number;
  override_thinking_level?: ThinkingGear | null;
  override_context_window?: number | null;
  enabled?: boolean;
}

export interface ModelUpdateInput {
  model_name?: string;
  model_kind?: ModelKind;
  embedding_dim?: number | null;
  routing_tags?: string[];
  priority_weight?: number;
  thinking_capability?: ThinkingCapability;
  supported_thinking_gears?: ThinkingGear[];
  preserve_reasoning_field?: boolean;
  supports_tool_calling?: boolean;
  physical_context_limit?: number;
  override_thinking_level?: ThinkingGear | null;
  override_context_window?: number | null;
  enabled?: boolean;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface AnthropicThinkingBlock {
  type: 'thinking' | 'redacted_thinking';
  thinking?: string;
  signature?: string;
  data?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  /** DeepSeek / OpenAI-compat reasoning trace preserved across multi-turn tool calls. */
  reasoning_content?: string;
  /** Anthropic thinking blocks preserved across multi-turn tool calls. */
  thinking_blocks?: AnthropicThinkingBlock[];
}

export type ToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } };

export type QuotaScopeType =
  | 'ENDPOINT'
  | 'ZONE'
  | 'MAYOR_RESERVE_POOL'
  | 'SYSTEM_OVERHEAD'
  /**
   * A long-running campaign's own daily ceiling (`campaigns.daily_token_budget`).
   *
   * Campaign work spans zones, so the zone ledger cannot bound it: one decree
   * could otherwise drain every zone it touches and still look healthy per zone.
   */
  | 'CAMPAIGN';

export interface QuotaChargeContext {
  zoneId?: string;
  taskId?: string;
  agentId?: string;
  isSystemOverhead?: boolean;
  isWorkerNpc?: boolean;
  ownerTimezone?: string;
  zoneDailyLimit?: number;
  systemOverheadDailyLimit?: number;
  reserveDailyLimit?: number;
  /** Set when the task belongs to a campaign; billed against its own ledger. */
  campaignId?: string;
  campaignDailyLimit?: number;
}

export interface ChatCompletionRequest {
  modelId?: string;
  routingTag?: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  temperature?: number;
  maxTokens?: number;
  thinkingGear?: ThinkingGear;
  contextWindowTokens?: number;
  quotaContext?: QuotaChargeContext;
  timeoutMs?: number;
  /**
   * Cancels the upstream request.
   *
   * The owner's "abort" has to reach the socket, otherwise the call keeps
   * running (and keeps billing) after the task was marked failed.
   */
  signal?: AbortSignal;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  thinkingTokens: number;
  totalTokens: number;
}

export interface ChatCompletionResponse {
  id: string;
  modelId: string;
  endpointId: string;
  modelName: string;
  protocol: ProtocolType;
  message: ChatMessage;
  finishReason: string;
  usage: TokenUsage;
  latencyMs: number;
  tokensPerSec: number | null;
  appliedThinkingGear: ThinkingGear;
  thinkingAutoAdjusted: boolean;
}

export interface EmbeddingRequest {
  modelId?: string;
  input: string | string[];
  dimensions?: number;
  quotaContext?: QuotaChargeContext;
  timeoutMs?: number;
}

export interface EmbeddingResponse {
  modelId: string;
  endpointId: string;
  modelName: string;
  embeddings: number[][];
  dimensions: number;
  usage: {
    promptTokens: number;
    totalTokens: number;
  };
  latencyMs: number;
}

export interface ThinkingMappingResult {
  capability: ThinkingCapability;
  requestedGear: ThinkingGear;
  effectiveGear: ThinkingGear;
  clamped: boolean;
  budgetTokens: number | null;
  stripTemperature: boolean;
  params: Record<string, unknown>;
  profileUsed: ThinkingProfile;
}

export interface ProbeResult {
  modelId: string;
  ok: boolean;
  latencyMs: number;
  tokensPerSec: number | null;
  supportsToolCalling: boolean;
  error?: string;
}

export interface QuotaLedgerRecord {
  ledger_date: string;
  scope_type: QuotaScopeType;
  scope_id: string;
  virtual_limit_tokens: number;
  consumed_tokens: number;
  prompt_tokens_sum: number;
  thinking_tokens_sum: number;
  output_tokens_sum: number;
  threshold_state: QuotaThresholdState;
  manual_topup_tokens: number;
  updated_at: Date;
}

export interface QuotaThresholdEvent {
  ledger: QuotaLedgerRecord;
  previousState: QuotaThresholdState | null;
  ratio: number;
  taskId?: string;
  zoneId?: string;
}
