-- V7.2 Wave 1: Autonomy core entities (D46-D52, D85, D88, D94, D95, D97)
-- Also adds PAUSED status support on workflow_runs and merge columns on campaigns.

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS merged_into_campaign_id UUID REFERENCES campaigns(campaign_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS merge_preview JSONB;

ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs
  ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('RUNNING', 'PAUSED', 'SUCCEEDED', 'FAILED', 'CANCELLED'));

-- D29 missing columns on agent_schedules
ALTER TABLE agent_schedules
  ADD COLUMN IF NOT EXISTS campaign_id UUID REFERENCES campaigns(campaign_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS timezone_mode VARCHAR(16) NOT NULL DEFAULT 'OWNER',
  ADD COLUMN IF NOT EXISTS timezone VARCHAR(64),
  ADD COLUMN IF NOT EXISTS misfire VARCHAR(24) NOT NULL DEFAULT 'RUN_LATEST',
  ADD COLUMN IF NOT EXISTS exceptions JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS deadline TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

-- D88: business_intents (one business effect per business_key)
CREATE TABLE IF NOT EXISTS business_intents (
  intent_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  business_key TEXT NOT NULL UNIQUE,
  purpose_ref TEXT NOT NULL,
  object_ref TEXT NOT NULL,
  period_key TEXT NOT NULL DEFAULT '',
  effect_kind VARCHAR(32) NOT NULL,
  intent_rev BIGINT NOT NULL DEFAULT 1,
  args_hash TEXT NOT NULL,
  source_ref TEXT NOT NULL DEFAULT '',
  previous_id UUID REFERENCES business_intents(intent_id) ON DELETE SET NULL,
  selected_ref TEXT,
  owner_ref TEXT,
  state VARCHAR(24) NOT NULL DEFAULT 'OPEN',
  receipt_ref TEXT,
  next_check TIMESTAMPTZ,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT business_intents_state_check CHECK (
    state IN ('OPEN', 'SELECTED', 'SENT', 'CONFIRMED', 'PROVEN_ABSENT', 'UNKNOWN', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_business_intents_state_check
  ON business_intents (state, next_check)
  WHERE state IN ('OPEN', 'SELECTED', 'SENT', 'UNKNOWN');

-- D52: delivery_outbox (durable notification & outbound delivery state)
CREATE TABLE IF NOT EXISTS delivery_outbox (
  delivery_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  message_key TEXT NOT NULL,
  channel_ref TEXT NOT NULL,
  payload_ref TEXT NOT NULL DEFAULT '',
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  state VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  provider_ref TEXT,
  last_error JSONB,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  intent_id UUID REFERENCES business_intents(intent_id) ON DELETE SET NULL,
  generation BIGINT NOT NULL DEFAULT 1,
  required_proof VARCHAR(24) NOT NULL DEFAULT 'DELIVERED',
  handled_at TIMESTAMPTZ,
  proof_ref TEXT,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (message_key, channel_ref),
  CONSTRAINT delivery_outbox_state_check CHECK (
    state IN ('PENDING', 'SENT', 'DELIVERED', 'UNKNOWN', 'FAILED', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_delivery_outbox_pending
  ON delivery_outbox (state, next_at)
  WHERE state IN ('PENDING', 'UNKNOWN', 'FAILED');

-- D85: due_actions (reliable wait conditions with single-successor resume_key)
CREATE TABLE IF NOT EXISTS due_actions (
  wait_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  subject_ref TEXT NOT NULL,
  kind VARCHAR(32) NOT NULL,
  condition_spec JSONB NOT NULL DEFAULT '{}'::jsonb,
  deadline TIMESTAMPTZ NOT NULL,
  fallback JSONB NOT NULL DEFAULT '{}'::jsonb,
  state VARCHAR(24) NOT NULL DEFAULT 'WAITING',
  version_ref BIGINT NOT NULL DEFAULT 1,
  mode VARCHAR(16) NOT NULL DEFAULT 'AUTO',
  owner_ref TEXT NOT NULL,
  next_check TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_check TIMESTAMPTZ,
  last_progress TIMESTAMPTZ,
  expected_ready TIMESTAMPTZ,
  satisfied_at TIMESTAMPTZ,
  eligible_at TIMESTAMPTZ,
  no_progress INTEGER NOT NULL DEFAULT 0,
  resume_key TEXT,
  successor_ref TEXT,
  first_progress_at TIMESTAMPTZ,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT due_actions_state_check CHECK (
    state IN ('WAITING', 'SATISFIED', 'TIMED_OUT', 'CANCELLED', 'SUPERSEDED')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_due_actions_resume_key
  ON due_actions (resume_key)
  WHERE resume_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_due_actions_open
  ON due_actions (next_check, deadline)
  WHERE state = 'WAITING';

-- D95: handover_receipts (cross-zone per-consumer delivery & handling receipts)
CREATE TABLE IF NOT EXISTS handover_receipts (
  handover_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  business_key TEXT NOT NULL,
  consumer_id TEXT NOT NULL,
  subscription_rev BIGINT NOT NULL DEFAULT 1,
  required BOOLEAN NOT NULL DEFAULT TRUE,
  owner_ref TEXT NOT NULL DEFAULT '',
  claimed_at TIMESTAMPTZ,
  payload_ref TEXT NOT NULL DEFAULT '',
  payload_hash TEXT NOT NULL DEFAULT '',
  validity JSONB NOT NULL DEFAULT '{}'::jsonb,
  deadline TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  handled_at TIMESTAMPTZ,
  result_ref TEXT,
  state VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check TIMESTAMPTZ,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_key, consumer_id),
  CONSTRAINT handover_receipts_state_check CHECK (
    state IN ('PENDING', 'RECEIVED', 'HANDLED', 'BLOCKED', 'EXPIRED', 'WAIVED')
  )
);

-- D94: input_snapshots (frozen period input manifests with append-only corrections)
CREATE TABLE IF NOT EXISTS input_snapshots (
  snapshot_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  run_id UUID REFERENCES workflow_runs(run_id) ON DELETE SET NULL,
  node_key TEXT NOT NULL,
  snapshot_rev BIGINT NOT NULL DEFAULT 1,
  source_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  frozen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  item_manifest_ref TEXT NOT NULL DEFAULT '',
  items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  manifest_digest TEXT NOT NULL,
  counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  previous_id UUID REFERENCES input_snapshots(snapshot_id) ON DELETE SET NULL,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, node_key, snapshot_rev)
);

-- D97: resource_conflicts (concurrent conflicting actions on same resource)
CREATE TABLE IF NOT EXISTS resource_conflicts (
  conflict_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  resource_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  fact_rev TEXT NOT NULL,
  contenders JSONB NOT NULL DEFAULT '[]'::jsonb,
  observed_digest TEXT NOT NULL,
  owner_ref TEXT NOT NULL DEFAULT '',
  state VARCHAR(24) NOT NULL DEFAULT 'OPEN',
  resolution JSONB,
  decision_id UUID REFERENCES decision_items(decision_id) ON DELETE SET NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  review_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (resource_key, scope_key, fact_rev),
  CONSTRAINT resource_conflicts_state_check CHECK (
    state IN ('OPEN', 'CHECKING', 'RESOLVED', 'STALE', 'CANCELLED')
  )
);

-- D46: task_history (ordered per-attempt step audit log)
CREATE TABLE IF NOT EXISTS task_history (
  history_id BIGSERIAL PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL DEFAULT 1,
  step_seq INTEGER NOT NULL,
  phase VARCHAR(32) NOT NULL,
  state_before VARCHAR(32) NOT NULL,
  state_after VARCHAR(32) NOT NULL,
  checkpoint_ref TEXT,
  reason TEXT NOT NULL DEFAULT '',
  actor_ref TEXT NOT NULL DEFAULT 'system',
  event_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_task_history_task_attempt
  ON task_history (task_id, attempt, step_seq, history_id);

-- D47: work_segments (execution segment tracking across zone/agent/release changes)
CREATE TABLE IF NOT EXISTS work_segments (
  segment_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  task_id UUID NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL DEFAULT 1,
  ordinal INTEGER NOT NULL,
  zone_id VARCHAR(64) NOT NULL,
  agent_id VARCHAR(64) NOT NULL,
  release_id UUID,
  tools_hash TEXT NOT NULL DEFAULT '',
  prompt_rev BIGINT NOT NULL DEFAULT 1,
  policy_rev BIGINT NOT NULL DEFAULT 1,
  inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  UNIQUE (task_id, attempt, ordinal)
);

-- D48: async_jobs (background job handles & heartbeat leases)
CREATE TABLE IF NOT EXISTS async_jobs (
  job_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  segment_id UUID REFERENCES work_segments(segment_id) ON DELETE SET NULL,
  task_id UUID REFERENCES tasks(task_id) ON DELETE CASCADE,
  zone_id VARCHAR(64),
  instance_id UUID,
  handle TEXT,
  backend_key TEXT,
  state VARCHAR(24) NOT NULL DEFAULT 'STARTING',
  resources JSONB NOT NULL DEFAULT '{}'::jsonb,
  progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deadline TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 minutes'),
  result_ref TEXT,
  last_report_seq BIGINT NOT NULL DEFAULT 0,
  start_key TEXT NOT NULL UNIQUE,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  version BIGINT NOT NULL DEFAULT 1,
  CONSTRAINT async_jobs_state_check CHECK (
    state IN ('STARTING', 'RUNNING', 'CANCELLING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_async_jobs_backend_handle
  ON async_jobs (backend_key, handle)
  WHERE backend_key IS NOT NULL AND handle IS NOT NULL;

-- D49: action_journal (external side-effect ledger)
CREATE TABLE IF NOT EXISTS action_journal (
  action_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  task_id UUID NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  segment_id UUID REFERENCES work_segments(segment_id) ON DELETE SET NULL,
  step_seq INTEGER NOT NULL DEFAULT 1,
  intent_rev BIGINT NOT NULL DEFAULT 1,
  action_key TEXT NOT NULL UNIQUE,
  args_hash TEXT NOT NULL,
  effect VARCHAR(24) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PLANNED',
  attempt INTEGER NOT NULL DEFAULT 1,
  approval_id UUID REFERENCES approval_requests(approval_id) ON DELETE SET NULL,
  provider_ref TEXT,
  receipt_ref TEXT,
  probe_spec JSONB NOT NULL DEFAULT '{}'::jsonb,
  next_check TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  intent_id UUID NOT NULL REFERENCES business_intents(intent_id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (intent_id)
);

-- D50: review_evidence (single-consumption verification evidence bound to task_rev & criteria)
CREATE TABLE IF NOT EXISTS review_evidence (
  evidence_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  task_id UUID NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL DEFAULT 1,
  reviewer_kind VARCHAR(16) NOT NULL,
  reviewer_ref TEXT NOT NULL,
  reviewer_id VARCHAR(64) REFERENCES agents(agent_id) ON DELETE SET NULL,
  task_rev BIGINT NOT NULL DEFAULT 1,
  release_id UUID,
  step_seq INTEGER NOT NULL DEFAULT 1,
  criteria_hash TEXT NOT NULL,
  subject_kind VARCHAR(24) NOT NULL,
  subject_hash TEXT NOT NULL,
  artifact_hash TEXT,
  outcome JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_hash TEXT NOT NULL,
  signature_ref TEXT NOT NULL DEFAULT '',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT review_evidence_kind_check CHECK (reviewer_kind IN ('AGENT', 'RULE', 'OWNER'))
);

-- D51: dedup_receipts (durable consumer/command idempotency ledger)
CREATE TABLE IF NOT EXISTS dedup_receipts (
  receipt_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  consumer_id TEXT NOT NULL,
  business_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  result_ref TEXT NOT NULL DEFAULT '',
  state VARCHAR(24) NOT NULL DEFAULT 'COMMITTED',
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (consumer_id, business_key)
);
