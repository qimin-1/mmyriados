import { SYSTEM_CONFIG_DEFAULTS } from './defaults.js';

export interface ConfigFieldError {
  readonly path: string;
  readonly reason: string;
}

const POSITIVE_INT_KEYS = new Set<string>([
  'auth.ws_ticket_sec',
  'auth.pairing_ttl_sec',
  'auth.session_hours',
  'auth.step_up_min',
  'approval.ttl_min',
  'approval.remind_before_min',
  'approval.high_impact_min',
  'staffing.resident_workers',
  'staffing.review_sample_floor',
  'workforce.max_tidal_clones',
  'council.war_room_max_rounds',
  'council.members_min',
  'council.members_max',
  'goal.empty_review_limit',
  'goal.review_interval_days',
  'goal.daily_token_limit',
  'workflow.max_subflow_depth',
  'workflow.node_timeout_sec',
  'workflow.job_timeout_sec',
  'workflow.max_pending_per_stream',
  'task.ordinary_tokens',
  'task.foundry_tokens',
  'task.evidence_ttl_sec',
  'gateway.action_slots',
  'gateway.inspection_slots',
  'gateway.background_slots',
  'runtime.max_concurrent_awake_zones',
  'runtime.health_failures',
  'edge.telemetry_sec',
  'edge.stale_sec',
  'edge.offline_sec',
  'edge.max_pending_events',
  'handoff.offer_ttl_sec',
  'handoff.owner_session_sec',
  'handoff.stale_frame_ms',
  'ws.heartbeat_sec',
  'ws.missed_limit',
  'autonomy.wait_scan_sec',
  'autonomy.resume_start_sec',
  'autonomy.stall_checks',
  'intake.review_interval_min',
]);

function num(merged: Record<string, unknown>, key: string): number {
  const raw = merged[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : Number.NaN;
}

/** Validates Ch. 18 config types and cross-field ordering invariants before commit. */
export function validateConfigPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  actor = 'OWNER_LOCAL',
): { valid: boolean; fieldErrors: ConfigFieldError[] } {
  const fieldErrors: ConfigFieldError[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in SYSTEM_CONFIG_DEFAULTS)) {
      fieldErrors.push({ path: k, reason: 'unknown configuration key' });
      continue;
    }
    if (k.startsWith('security.') && actor !== 'OWNER_LOCAL') {
      fieldErrors.push({ path: k, reason: 'security fixed contract keys cannot be altered remotely/via chat' });
    }
    if (POSITIVE_INT_KEYS.has(k) && (typeof v !== 'number' || !Number.isInteger(v) || v <= 0)) {
      fieldErrors.push({ path: k, reason: 'must be a positive integer' });
    }
  }
  const merged = { ...SYSTEM_CONFIG_DEFAULTS, ...current, ...patch };
  if (num(merged, 'runtime.resume_ratio') >= num(merged, 'runtime.host_ram_evict_ratio')) {
    fieldErrors.push({ path: 'runtime.resume_ratio', reason: 'must be strictly lower than runtime.host_ram_evict_ratio' });
  }
  const dw = num(merged, 'runtime.disk_warn');
  const dp = num(merged, 'runtime.disk_pause');
  const dc = num(merged, 'runtime.disk_critical');
  if (!(dw < dp && dp < dc)) {
    fieldErrors.push({ path: 'runtime.disk_pause', reason: 'must satisfy disk_warn < disk_pause < disk_critical' });
  }
  if (num(merged, 'edge.stale_sec') >= num(merged, 'edge.offline_sec')) {
    fieldErrors.push({ path: 'edge.offline_sec', reason: 'must exceed edge.stale_sec' });
  }
  if (num(merged, 'council.members_min') > num(merged, 'council.members_max')) {
    fieldErrors.push({ path: 'council.members_min', reason: 'cannot exceed council.members_max' });
  }
  if (num(merged, 'router.jitter_min_ms') > num(merged, 'router.jitter_max_ms')) {
    fieldErrors.push({ path: 'router.jitter_min_ms', reason: 'cannot exceed router.jitter_max_ms' });
  }
  if (num(merged, 'embedding.min_dim') > num(merged, 'embedding.max_dim')) {
    fieldErrors.push({ path: 'embedding.min_dim', reason: 'cannot exceed embedding.max_dim' });
  }
  const qy = num(merged, 'quota.yellow_warning_ratio');
  const qs = num(merged, 'quota.strong_warning_ratio');
  const qo = num(merged, 'quota.orange_soft_stop_ratio');
  if (!(qy < qs && qs <= qo)) {
    fieldErrors.push({ path: 'quota.strong_warning_ratio', reason: 'must satisfy yellow < strong <= orange' });
  }
  return { valid: fieldErrors.length === 0, fieldErrors };
}
