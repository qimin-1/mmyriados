-- V7.2 Wave 2: Governance, revision history, grants, and per-request model finance
-- (D36, D37, D38, D39, D40, D41, D79, D89).

-- D36: revision_history (redacted config & prompt snapshots)
CREATE TABLE IF NOT EXISTS revision_history (
  revision_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  object_ref TEXT NOT NULL,
  rev BIGINT NOT NULL,
  global_rev BIGINT,
  previous_id UUID REFERENCES revision_history(revision_id) ON DELETE SET NULL,
  diff JSONB NOT NULL DEFAULT '{}'::jsonb,
  snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_ref TEXT NOT NULL DEFAULT 'OWNER',
  reason TEXT NOT NULL DEFAULT '',
  effective_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (object_ref, rev)
);

-- D37: town_control (single-row town control authority, epoch & timezone cutover)
CREATE TABLE IF NOT EXISTS town_control (
  town_id VARCHAR(64) PRIMARY KEY,
  global_rev BIGINT NOT NULL DEFAULT 1,
  epoch BIGINT NOT NULL DEFAULT 0,
  primary_instance TEXT NOT NULL DEFAULT 'town-server-primary',
  lock_until TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '1 hour'),
  stop_state VARCHAR(24) NOT NULL DEFAULT 'RUNNING',
  stopped_by TEXT,
  reason TEXT,
  stop_at TIMESTAMPTZ,
  owner_timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Shanghai',
  next_cutover TIMESTAMPTZ,
  pending_timezone VARCHAR(64),
  pending_tz_rev BIGINT,
  applied_tz_rev BIGINT NOT NULL DEFAULT 1,
  transfer_ref TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT town_control_stop_state_check CHECK (stop_state IN ('RUNNING', 'STOPPED', 'READ_ONLY'))
);

INSERT INTO town_control (town_id, global_rev, epoch, stop_state, owner_timezone)
VALUES ('default', 1, 0, 'RUNNING', 'Asia/Shanghai')
ON CONFLICT (town_id) DO NOTHING;

-- D38: policy_grants (scoped explicit authorizations)
CREATE TABLE IF NOT EXISTS policy_grants (
  grant_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  principal TEXT NOT NULL,
  resource TEXT NOT NULL,
  actions TEXT[] NOT NULL DEFAULT '{}',
  limits JSONB NOT NULL DEFAULT '{}'::jsonb,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  approved_by TEXT NOT NULL DEFAULT 'OWNER',
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  revoked_at TIMESTAMPTZ,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT policy_grants_status_check CHECK (status IN ('PENDING', 'ACTIVE', 'REVOKED', 'EXPIRED'))
);

CREATE INDEX IF NOT EXISTS idx_policy_grants_lookup
  ON policy_grants (principal, resource, status);

-- D39: credential_pools (shared concurrency & quota pools by actual credential identity)
CREATE TABLE IF NOT EXISTS credential_pools (
  pool_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  alias_ref VARCHAR(96) NOT NULL,
  identity_ref TEXT NOT NULL UNIQUE,
  max_concurrency INTEGER NOT NULL DEFAULT 5,
  quota BIGINT NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- D79: model_prices (versioned model pricing, non-overlapping active intervals)
CREATE TABLE IF NOT EXISTS model_prices (
  price_rev UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  model_id VARCHAR(96) NOT NULL,
  currency VARCHAR(8) NOT NULL DEFAULT 'USD',
  units BIGINT NOT NULL DEFAULT 1000000,
  input NUMERIC(24,8) NOT NULL DEFAULT 0,
  output NUMERIC(24,8) NOT NULL DEFAULT 0,
  cached NUMERIC(24,8),
  extra JSONB NOT NULL DEFAULT '{}'::jsonb,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT model_prices_non_negative CHECK (input >= 0 AND output >= 0 AND (cached IS NULL OR cached >= 0))
);

CREATE INDEX IF NOT EXISTS idx_model_prices_active
  ON model_prices (model_id, currency, starts_at DESC);

-- D89: model_spend_mandates (owner spend authorization for paid autonomous runs)
CREATE TABLE IF NOT EXISTS model_spend_mandates (
  mandate_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  owner_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
  channel_scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  purposes TEXT[] NOT NULL DEFAULT '{}',
  currency VARCHAR(8) NOT NULL DEFAULT 'USD',
  per_call NUMERIC(24,8) NOT NULL DEFAULT 0,
  per_day NUMERIC(24,8) NOT NULL DEFAULT 0,
  mode VARCHAR(16) NOT NULL DEFAULT 'STANDING',
  valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  valid_to TIMESTAMPTZ NOT NULL,
  approved_ref TEXT NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
  revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT model_spend_mandates_mode_check CHECK (mode IN ('ONCE', 'STANDING')),
  CONSTRAINT model_spend_mandates_state_check CHECK (state IN ('ACTIVE', 'PAUSED', 'REVOKED', 'EXPIRED')),
  CONSTRAINT model_spend_mandates_limits_check CHECK (per_call >= 0 AND per_day >= per_call)
);

-- D40: model_requests (per-call lifecycle, reservation & billing ledger)
CREATE TABLE IF NOT EXISTS model_requests (
  request_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  logical_call_id UUID NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  model_id VARCHAR(96) NOT NULL,
  endpoint_id VARCHAR(64) NOT NULL,
  pool_id UUID REFERENCES credential_pools(pool_id) ON DELETE SET NULL,
  agent_id VARCHAR(64),
  zone_id VARCHAR(64),
  task_id UUID REFERENCES tasks(task_id) ON DELETE SET NULL,
  campaign_id UUID REFERENCES campaigns(campaign_id) ON DELETE SET NULL,
  schedule_run_id UUID REFERENCES schedule_runs(schedule_run_id) ON DELETE SET NULL,
  category VARCHAR(32) NOT NULL DEFAULT 'CHAT',
  price_rev UUID REFERENCES model_prices(price_rev) ON DELETE SET NULL,
  ledger_date DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')::date,
  usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  reserved BIGINT NOT NULL DEFAULT 0,
  actual BIGINT,
  cost NUMERIC(24,8),
  currency VARCHAR(8),
  state VARCHAR(24) NOT NULL DEFAULT 'RESERVED',
  estimate BOOLEAN NOT NULL DEFAULT TRUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  mandate_id UUID REFERENCES model_spend_mandates(mandate_id) ON DELETE SET NULL,
  mandate_rev BIGINT,
  cost_hold NUMERIC(24,8),
  purpose VARCHAR(32) NOT NULL DEFAULT 'WORK',
  profile_rev BIGINT,
  sent_params JSONB NOT NULL DEFAULT '{}'::jsonb,
  effective_params JSONB NOT NULL DEFAULT '{}'::jsonb,
  staff_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (logical_call_id, attempt),
  CONSTRAINT model_requests_state_check CHECK (state IN ('RESERVED', 'SENT', 'ESTIMATED', 'SETTLED', 'VOID'))
);

CREATE INDEX IF NOT EXISTS idx_model_requests_ledger
  ON model_requests (ledger_date, state, started_at DESC);

-- D41: budget_entries (idempotent ledger postings: HOLD/RELEASE/DEBIT/TOPUP/GRANT/ADJUST)
CREATE TABLE IF NOT EXISTS budget_entries (
  entry_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  entry_key TEXT NOT NULL UNIQUE,
  request_id UUID REFERENCES model_requests(request_id) ON DELETE SET NULL,
  scope_type VARCHAR(24) NOT NULL,
  scope_id TEXT NOT NULL,
  ledger_date DATE NOT NULL,
  kind VARCHAR(24) NOT NULL,
  amount BIGINT NOT NULL DEFAULT 0,
  currency VARCHAR(8),
  cost_delta NUMERIC(24,8),
  approval_id UUID REFERENCES approval_requests(approval_id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  actor_ref TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT budget_entries_kind_check CHECK (kind IN ('HOLD', 'RELEASE', 'DEBIT', 'TOPUP', 'GRANT', 'ADJUST'))
);

CREATE INDEX IF NOT EXISTS idx_budget_entries_scope
  ON budget_entries (scope_type, scope_id, ledger_date);
