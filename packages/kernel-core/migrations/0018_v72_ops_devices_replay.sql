-- V7.2 Wave 4: Devices, sensor rules, channels, handoffs, change plans, incidents,
-- backups, continuity records, restore cases, world replay, privacy, preferences, monitor
-- (D65-D76, D80, D83, D84, D90, D91).

-- D65: device_instances
CREATE TABLE IF NOT EXISTS device_instances (
  instance_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  device_id VARCHAR(64) NOT NULL,
  device_type VARCHAR(32) NOT NULL DEFAULT 'ANDROID_PIXEL_APP',
  label TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT 'default',
  identity_ref TEXT NOT NULL DEFAULT '',
  capability JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed JSONB NOT NULL DEFAULT '{}'::jsonb,
  state VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  pairing_id UUID REFERENCES edge_pairing_tokens(token_id) ON DELETE SET NULL,
  replaced_by UUID REFERENCES device_instances(instance_id) ON DELETE SET NULL,
  last_seen TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT device_instances_state_check CHECK (
    state IN ('ACTIVE', 'PAUSED', 'REPLACED', 'REVOKED', 'OFFLINE')
  )
);

CREATE INDEX IF NOT EXISTS idx_device_instances_device
  ON device_instances (device_id, state);

-- D66: edge_events (device event inbox with boot_id + seq ordering)
CREATE TABLE IF NOT EXISTS edge_events (
  edge_event_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  instance_id UUID NOT NULL REFERENCES device_instances(instance_id) ON DELETE CASCADE,
  boot_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  seq BIGINT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  category VARCHAR(32) NOT NULL,
  payload_ref TEXT NOT NULL DEFAULT '',
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  fingerprint TEXT,
  quality VARCHAR(24) NOT NULL DEFAULT 'FRESH',
  UNIQUE (instance_id, event_key),
  UNIQUE (instance_id, boot_id, seq)
);

-- D67: sensor_rules
CREATE TABLE IF NOT EXISTS sensor_rules (
  rule_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name TEXT NOT NULL DEFAULT '',
  scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  conditions JSONB NOT NULL DEFAULT '{}'::jsonb,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  recovery JSONB NOT NULL DEFAULT '{}'::jsonb,
  silence_sec INTEGER NOT NULL DEFAULT 0,
  severity VARCHAR(16) NOT NULL DEFAULT 'WARN',
  action_spec JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- D68: life_occurrences
CREATE TABLE IF NOT EXISTS life_occurrences (
  occurrence_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  item_id UUID NOT NULL REFERENCES life_concierge_items(item_id) ON DELETE CASCADE,
  planned_date DATE NOT NULL,
  schedule_version BIGINT NOT NULL DEFAULT 1,
  reminders JSONB NOT NULL DEFAULT '[]'::jsonb,
  state VARCHAR(24) NOT NULL DEFAULT 'OPEN',
  source_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  task_id UUID REFERENCES tasks(task_id) ON DELETE SET NULL,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (item_id, planned_date, schedule_version)
);

-- D69: notify_channels
CREATE TABLE IF NOT EXISTS notify_channels (
  channel_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  kind VARCHAR(32) NOT NULL,
  alias_ref TEXT,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  owner_binding TEXT,
  subscriptions JSONB NOT NULL DEFAULT '[]'::jsonb,
  quiet JSONB NOT NULL DEFAULT '{}'::jsonb,
  priority INTEGER NOT NULL DEFAULT 10,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_test JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- D70: screen_handoffs
CREATE TABLE IF NOT EXISTS screen_handoffs (
  handoff_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  task_id UUID NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  instance_id UUID REFERENCES device_instances(instance_id) ON DELETE SET NULL,
  controller VARCHAR(24) NOT NULL DEFAULT 'OWNER',
  state VARCHAR(24) NOT NULL DEFAULT 'OFFERED',
  frame_rev BIGINT NOT NULL DEFAULT 1,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  outcome VARCHAR(32),
  CONSTRAINT screen_handoffs_state_check CHECK (
    state IN ('OFFERED', 'ACTIVE', 'DECLINED', 'EXPIRED', 'RETURNED', 'COMPLETED', 'CANCELLED')
  )
);

-- D71: change_plans (Nexus graph-verified batch changes)
CREATE TABLE IF NOT EXISTS change_plans (
  change_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  actor_ref TEXT NOT NULL DEFAULT 'OWNER',
  base_rev BIGINT NOT NULL DEFAULT 1,
  graph_rev BIGINT NOT NULL DEFAULT 1,
  diff JSONB NOT NULL DEFAULT '{}'::jsonb,
  impact JSONB NOT NULL DEFAULT '{}'::jsonb,
  digest TEXT NOT NULL,
  approval_id UUID REFERENCES approval_requests(approval_id) ON DELETE SET NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'PREVIEWED',
  rollback_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (change_id, digest),
  CONSTRAINT change_plans_state_check CHECK (
    state IN ('PREVIEWED', 'VALIDATED', 'AWAITING_APPROVAL', 'APPLYING', 'APPLIED', 'VERIFIED', 'ROLLED_BACK', 'CANCELLED', 'FAILED')
  )
);

-- D72: change_steps
CREATE TABLE IF NOT EXISTS change_steps (
  change_step_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  change_id UUID NOT NULL REFERENCES change_plans(change_id) ON DELETE CASCADE,
  node_id VARCHAR(96) NOT NULL,
  phase VARCHAR(24) NOT NULL DEFAULT 'APPLY',
  target_rev BIGINT NOT NULL DEFAULT 1,
  previous_ref TEXT NOT NULL DEFAULT '',
  actual_rev BIGINT,
  manual_override_at TIMESTAMPTZ,
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
  check_result JSONB NOT NULL DEFAULT '{}'::jsonb,
  retries INTEGER NOT NULL DEFAULT 0,
  next_at TIMESTAMPTZ,
  UNIQUE (change_id, node_id, phase)
);

-- D73: incidents (Audit-Ops persistent root-problem tracking)
CREATE TABLE IF NOT EXISTS incidents (
  incident_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  fingerprint TEXT NOT NULL,
  correlation_id UUID NOT NULL DEFAULT uuid_generate_v4(),
  severity VARCHAR(16) NOT NULL DEFAULT 'WARN',
  owner_ref TEXT NOT NULL DEFAULT 'audit-ops',
  resource_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  root_attempts INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'OPEN',
  escalation INTEGER NOT NULL DEFAULT 0,
  due_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  resolved_at TIMESTAMPTZ,
  muted_until TIMESTAMPTZ,
  followup_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT incidents_status_check CHECK (
    status IN ('OPEN', 'CLAIMED', 'WAITING', 'RESOLVED', 'REOPENED')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_active_fingerprint
  ON incidents (fingerprint)
  WHERE status IN ('OPEN', 'CLAIMED', 'WAITING', 'REOPENED');

-- D74: backup_sets
CREATE TABLE IF NOT EXISTS backup_sets (
  backup_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  format_version INTEGER NOT NULL DEFAULT 1,
  snapshot_seq BIGINT NOT NULL DEFAULT 1,
  kind VARCHAR(24) NOT NULL DEFAULT 'FULL',
  manifest_ref TEXT NOT NULL,
  checksum TEXT NOT NULL,
  scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'CREATED',
  verified_at TIMESTAMPTZ,
  restore_report JSONB,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT backup_sets_status_check CHECK (
    status IN ('CREATED', 'VERIFIED', 'DRILLED', 'FAILED', 'EXPIRED', 'DELETED')
  )
);

-- D90: continuity_records
CREATE TABLE IF NOT EXISTS continuity_records (
  record_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  town_id VARCHAR(64) NOT NULL DEFAULT 'default',
  stream VARCHAR(24) NOT NULL,
  record_no BIGINT NOT NULL,
  event_key TEXT NOT NULL,
  kind VARCHAR(32) NOT NULL,
  subject_ref TEXT NOT NULL,
  digest TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  prior_digest TEXT,
  copy_ref TEXT,
  confirmed_at TIMESTAMPTZ,
  UNIQUE (town_id, stream, record_no),
  UNIQUE (town_id, event_key)
);

-- D91: restore_cases
CREATE TABLE IF NOT EXISTS restore_cases (
  restore_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  backup_id UUID REFERENCES backup_sets(backup_id) ON DELETE SET NULL,
  mode VARCHAR(24) NOT NULL DEFAULT 'DRILL',
  snapshot_marks JSONB NOT NULL DEFAULT '{}'::jsonb,
  confirmed_marks JSONB NOT NULL DEFAULT '{}'::jsonb,
  gaps JSONB NOT NULL DEFAULT '[]'::jsonb,
  blocked_scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  previous_primary TEXT NOT NULL DEFAULT '',
  old_stop_ref TEXT,
  takeover_ref TEXT,
  target_instance TEXT NOT NULL DEFAULT 'local',
  review_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  state VARCHAR(24) NOT NULL DEFAULT 'PRECHECK',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  report_ref TEXT,
  version BIGINT NOT NULL DEFAULT 1,
  CONSTRAINT restore_cases_mode_check CHECK (mode IN ('PLANNED_MOVE', 'HOST_LOST', 'DRILL')),
  CONSTRAINT restore_cases_state_check CHECK (
    state IN ('PRECHECK', 'ISOLATED', 'RECONCILING', 'READY', 'PARTIAL', 'RESUMED', 'FAILED', 'CANCELLED')
  )
);

-- D75: world_events (read-only replay projection stream)
CREATE TABLE IF NOT EXISTS world_events (
  world_seq BIGSERIAL PRIMARY KEY,
  stream_epoch BIGINT NOT NULL DEFAULT 1,
  source_key TEXT NOT NULL UNIQUE,
  type VARCHAR(48) NOT NULL,
  entity_ref TEXT NOT NULL,
  entity_rev BIGINT NOT NULL DEFAULT 1,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source_zone_id VARCHAR(64),
  source_release_id UUID
);

-- D76: world_snapshots
CREATE TABLE IF NOT EXISTS world_snapshots (
  snapshot_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  stream_epoch BIGINT NOT NULL DEFAULT 1,
  world_seq BIGINT NOT NULL,
  scene_version INTEGER NOT NULL DEFAULT 1,
  payload_ref TEXT NOT NULL DEFAULT '',
  snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  checksum TEXT NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (stream_epoch, world_seq)
);

-- D80: privacy_actions (tombstone log without deleted body)
CREATE TABLE IF NOT EXISTS privacy_actions (
  privacy_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  subject_ref TEXT NOT NULL,
  scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  requested_by TEXT NOT NULL,
  action VARCHAR(24) NOT NULL DEFAULT 'ERASE',
  references_found JSONB NOT NULL DEFAULT '[]'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'PREVIEWED',
  tombstone_ref TEXT,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT privacy_actions_status_check CHECK (status IN ('PREVIEWED', 'CONFIRMED', 'CANCELLED', 'COMPLETED'))
);

-- D83: user_preferences
CREATE TABLE IF NOT EXISTS user_preferences (
  preference_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
  scope TEXT NOT NULL DEFAULT 'global',
  subject_ref TEXT NOT NULL DEFAULT 'default',
  key TEXT NOT NULL,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, scope, subject_ref, key)
);

-- D84: monitor_samples
CREATE TABLE IF NOT EXISTS monitor_samples (
  sample_id BIGSERIAL PRIMARY KEY,
  source_ref TEXT NOT NULL,
  metric TEXT NOT NULL,
  bucket_at TIMESTAMPTZ NOT NULL,
  period_sec INTEGER NOT NULL DEFAULT 60,
  value NUMERIC(24,8) NOT NULL,
  unit VARCHAR(32) NOT NULL DEFAULT 'count',
  labels JSONB NOT NULL DEFAULT '{}'::jsonb,
  quality VARCHAR(16) NOT NULL DEFAULT 'OK'
);

CREATE INDEX IF NOT EXISTS idx_monitor_samples_lookup
  ON monitor_samples (source_ref, metric, bucket_at DESC);
