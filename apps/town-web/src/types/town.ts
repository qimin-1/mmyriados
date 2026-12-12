import type {
  AdapterType,
  AgentLifecycleState,
  AgentRole,
  AutonomyMode,
  CausalDimension,
  ChatMode,
  LeasePlane,
  LifecycleMode,
  ModelKind,
  ProtocolType,
  QuotaThresholdState,
  ThinkingCapability,
  ThinkingGear,
  WsChannel,
  ZoneCategory,
  ZoneManifest,
  ZoneRuntimeStatus,
  ZoneUiSpec,
} from '@ai-town/shared-types';

export type OrbEventType = 'TOOL_CALL' | 'INSPECTION' | 'PLAYBOOK' | 'DEPOT' | 'PERCEPTION';

export interface TownUser {
  username: string;
  displayName: string;
}

export interface HostDoctorToolStatus {
  name: 'git' | 'uv' | 'python3' | 'bwrap' | 'pg_dump';
  available: boolean;
  version?: string;
  path?: string;
  required: boolean;
  hint?: string;
}

export interface HostDoctorReport {
  ok: boolean;
  tools: HostDoctorToolStatus[];
  dataDirWritable?: boolean;
  pgConnected?: boolean;
}

export interface BootstrapStatus {
  needsUserSetup: boolean;
  needsModelSetup: boolean;
  hasUsers: boolean;
  hasEndpoints: boolean;
  hasChatModel: boolean;
  nextPulseAt?: string | null;
  timezone?: string;
}

export interface TownZone {
  zone_id: string;
  display_name: string;
  category: ZoneCategory;
  adapter_type: AdapterType;
  autonomy_override?: AutonomyMode | null;
  lifecycle_mode: LifecycleMode;
  runtime_status: ZoneRuntimeStatus;
  max_action_slots: number;
  lease_ttl_sec: number;
  idle_sleep_sec: number;
  has_gui_screen: boolean;
  grid_x: number;
  grid_z: number;
  manifest_json: ZoneManifest;
  ui_schema_json: ZoneUiSpec;
  daily_virtual_quota?: number | null;
  active_slots?: number;
  queued_agents?: string[];
  async_progress?: number;
  last_used_at?: string;
}

export interface TownAgent {
  agent_id: string;
  display_name: string;
  role: AgentRole;
  ministry_group?: string | null;
  is_ephemeral_clone?: boolean;
  home_zone_id: string;
  current_zone_id: string;
  pinned_zone_id?: string | null;
  waiting_for_zone_id?: string | null;
  /**
   * When the agent joined its current door queue.
   *
   * Ordered with `wait_priority` by the gateway; the scene uses it to number the
   * queue badge, which is what tells the owner whether a stalled zone is about to
   * unblock.
   */
  queued_since?: string | null;
  /** Priority the queue orders by; higher goes first among equal wait times. */
  wait_priority?: number | null;
  lifecycle_state: AgentLifecycleState;
  active_task_id?: string | null;
  routing_tag: string;
  preferred_model_id?: string | null;
  persona_card?: string;
  last_active_at?: string | null;
}

export interface ActiveBridge {
  id: string;
  agentId: string;
  fromZoneId: string;
  toZoneId: string;
  plane: LeasePlane;
  bridgeColor: string;
  createdAt: number;
}

export interface OrbEvent {
  id: string;
  orbType: OrbEventType;
  fromZoneId: string;
  toZoneId: string;
  label: string;
  createdAt: number;
}

export interface CyberpulseItem {
  agentId: string;
  zoneId: string;
  stageText: string;
  reasoningTokensDelta: number;
  rateTps: number;
  updatedAt: number;
}

export interface MatrixLine {
  id: string;
  lane: 'KERNEL' | 'CODE_FLOW';
  level: string;
  text: string;
  ts: string;
}

export interface AgentChatMessage {
  message_seq: number;
  agent_id: string;
  sender_type: 'USER' | 'AGENT' | 'SYSTEM_EVENT';
  chat_mode: ChatMode;
  content: string;
  attachments_json: Array<{ name: string; uri: string; mime?: string; size?: number }>;
  tokens_used: number;
  created_at: string;
}

export interface ApiEndpointRecord {
  endpoint_id: string;
  display_name: string;
  protocol_type: ProtocolType;
  base_url: string;
  api_key_vault_ref: string;
  available_models_cache: string[];
  max_concurrency: number;
  stagger_jitter_ms: number;
  daily_virtual_quota: number;
  cooldown_until?: string | null;
  enabled: boolean;
}

export interface ApiModelRecord {
  model_id: string;
  endpoint_id: string;
  model_name: string;
  model_kind: ModelKind;
  embedding_dim?: number | null;
  routing_tags: string[];
  priority_weight: number;
  thinking_capability: ThinkingCapability;
  supported_thinking_gears: ThinkingGear[];
  preserve_reasoning_field: boolean;
  supports_tool_calling: boolean;
  physical_context_limit: number;
  override_thinking_level?: ThinkingGear | null;
  /**
   * Per-model context window override.
   *
   * The column and the PATCH field have existed all along; the record type did
   * not carry it, so the vault panel had no way to display or edit it.
   */
  override_context_window?: number | null;
  last_latency_ms?: number | null;
  last_tokens_per_sec?: number | null;
  enabled: boolean;
}

export interface QuotaLedgerRecord {
  ledger_date: string;
  scope_type: 'ENDPOINT' | 'ZONE' | 'MAYOR_RESERVE_POOL' | 'SYSTEM_OVERHEAD';
  scope_id: string;
  virtual_limit_tokens: number;
  consumed_tokens: number;
  prompt_tokens_sum: number;
  thinking_tokens_sum: number;
  output_tokens_sum: number;
  threshold_state: QuotaThresholdState;
  manual_topup_tokens: number;
}

export interface ArchiveEventRecord {
  event_id: number;
  event_category: string;
  source_id: string;
  is_untrusted_ext?: boolean;
  summary_text: string;
  occurred_at: string;
}

export interface ResidentHistoryPayload {
  agentId: string;
  activations: Array<{
    activation_id: number;
    wakeup_source: string;
    zone_id: string;
    task_id?: string | null;
    status: string;
    tokens: number;
    duration_ms: number;
    summary_text: string;
    created_at: string;
  }>;
  dossiers: Array<{
    dossier_id: string;
    hierarchy_path: string;
    level_depth: number;
    title: string;
    executive_summary: string;
    created_at: string;
  }>;
  tasks: Array<{
    task_id: string;
    title: string;
    status: string;
    created_at: string;
    completed_at: string | null;
  }>;
}

export interface LibraryMemoryRecord {
  memory_id: string;
  namespace: string;
  category: string;
  content: string;
  has_embedding: boolean;
  created_at: string;
}

export interface PlaybookRecord {
  playbook_id: string;
  scope_zone_id: string;
  title?: string;
  when_scenario: string;
  do_rule: string;
  pitfall_warning: string;
  confidence_score: number;
  is_pinned_iron_law: boolean;
  status: string;
  hit_count?: number;
  updated_at: string;
}

/**
 * One dossier node.
 *
 * `browseArchiveTree` serialises its camelCase records straight to JSON, while
 * every other row in this file is a snake_case table row. The tree read
 * `node.title` off an object that only had `title` in camelCase for its *id*
 * fields — `dossierId`, `levelDepth`, `executiveSummary` — so titles and levels
 * rendered empty. One interface, camelCase, matching what the route sends.
 */
export interface DossierNodeRecord {
  dossierId: string;
  parentDossierId: string | null;
  hierarchyPath: string;
  levelDepth: number;
  dossierType: string;
  subjectRefId: string | null;
  title: string;
  executiveSummary: string;
  linkedEventIds: number[];
  createdAt: string;
  updatedAt: string;
}

export interface SkillRecord {
  skill_id: string;
  display_name: string;
  domain_category: string;
  brief_trigger_desc: string;
  full_skill_markdown: string;
  source_repo_url?: string | null;
  security_scan_state: 'QUARANTINED' | 'VERIFIED_SAFE' | 'REJECTED_MALICIOUS';
  security_report_json: Record<string, unknown>;
  borrowed_count: number;
  effectiveness_score: number;
  enabled: boolean;
  last_synced_at: string;
}

export interface NexusNodeRecord {
  nodeId: string;
  causalDimension: CausalDimension;
  nodeType: string;
  displayName: string;
  configPointer: Record<string, unknown>;
  healthState: string;
  updatedAt?: string;
}

export interface NexusEdgeRecord {
  edgeId: string;
  upstreamNodeId: string;
  downstreamNodeId: string;
  relationType: string;
  bindingMode: 'LIVE_POINTER' | 'OBSERVED_TRAFFIC';
}

export interface EdgeDeviceRecord {
  device_id: string;
  device_type: string;
  mapped_zone_id?: string | null;
  online_status: string;
  latest_metrics: Record<string, unknown>;
  last_seen_at: string;
}

export interface ApprovalRecord {
  approval_id: string;
  task_id?: string | null;
  agent_id: string;
  risk_category: string;
  /**
   * The column is `action_summary`; `approval_requests` has no `summary_text`.
   *
   * `SELECT *` returns `action_summary`, so the console rendered `undefined` for every
   * pending approval. The Android client already maps the right name.
   */
  action_summary: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  created_at: string;
}

export interface ActivationLogRecord {
  activation_id: number;
  agent_id: string;
  agent_role: string;
  wakeup_source: string;
  zone_id?: string | null;
  plane?: string | null;
  summary_text: string;
  duration_ms: number;
  prompt_tokens: number;
  thinking_tokens: number;
  output_tokens: number;
  status: string;
  created_at: string;
}

export interface TownToast {
  id: string;
  title: string;
  message: string;
  level: 'info' | 'warning' | 'error';
  healActionId?: string;
  createdAt: number;
}

export interface WsFrameEnvelope {
  channel: WsChannel;
  type: string;
  ts: string;
  seq: number;
  payload: Record<string, unknown>;
}
