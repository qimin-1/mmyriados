-- Long-term goals that can actually run (V7.2 §04, D13/D42/D43/D44/D45/D96).
--
-- `campaigns` existed as a decree board: a title, raw goal and status. A verdict
-- could create one, but no plan could be published, no run could be started, and a
-- task never carried `campaign_id` (measured: 212 tasks, 0 linked). This migration
-- adds the columns the lifecycle needs and the four tables that make a goal
-- traceable from "what the owner asked" to "which node ran as which task".
--
-- Deliberately not added: the rest of the D13 §15 column list (notification policy
-- details, per-run cost caps). They are written here only when a reader exists; a
-- column nobody reads is a second truth that drifts.

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS owner_agent_id VARCHAR(64) REFERENCES agents(agent_id),
  ADD COLUMN IF NOT EXISTS deputy_id VARCHAR(64) REFERENCES agents(agent_id),
  ADD COLUMN IF NOT EXISTS scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS plan_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS review_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deadline TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS stop_rule JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS notification JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS overlap_policy VARCHAR(16) NOT NULL DEFAULT 'QUEUE',
  ADD COLUMN IF NOT EXISTS input_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS delivery_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS closed_reason TEXT;

-- §04.6: an overlap policy is one of four words. Anything else is a caller bug and
-- should fail at write time, not silently behave like QUEUE.
ALTER TABLE campaigns
  ADD CONSTRAINT campaigns_overlap_policy_check
  CHECK (overlap_policy IN ('QUEUE', 'LATEST', 'MERGE', 'PARALLEL'));

-- D42: an immutable plan version. §04.3 "每个已发布计划不可变" — a new revision is a
-- new row, so a run can always name the exact graph it executed.
CREATE TABLE IF NOT EXISTS workflow_versions (
  plan_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  campaign_id UUID NOT NULL REFERENCES campaigns(campaign_id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,
  graph JSONB NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PUBLISHED',
  published_by VARCHAR(64),
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, plan_version),
  CONSTRAINT workflow_versions_status_check CHECK (status IN ('DRAFT', 'PUBLISHED', 'RETIRED'))
);

-- D43: one execution of one plan version. `trigger_key` is the dedupe key: the same
-- business period must not create a second run, whether the call came from a
-- schedule tick, a manual "run now" or a recovery retry.
CREATE TABLE IF NOT EXISTS workflow_runs (
  run_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  campaign_id UUID NOT NULL REFERENCES campaigns(campaign_id) ON DELETE CASCADE,
  plan_id UUID NOT NULL REFERENCES workflow_versions(plan_id),
  plan_version INTEGER NOT NULL,
  trigger_key TEXT NOT NULL,
  trigger_source VARCHAR(16) NOT NULL,
  period_key VARCHAR(64),
  status VARCHAR(16) NOT NULL DEFAULT 'RUNNING',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (trigger_key),
  CONSTRAINT workflow_runs_status_check CHECK (status IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  CONSTRAINT workflow_runs_source_check CHECK (trigger_source IN ('MANUAL', 'SCHEDULE', 'RECOVERY', 'REPEAT'))
);

CREATE INDEX IF NOT EXISTS idx_workflow_runs_campaign
  ON workflow_runs (campaign_id, started_at DESC);

-- D44: one instance of one plan node inside a run. A TASK node points at the real
-- task row it created; its status is derived from that task, never guessed.
CREATE TABLE IF NOT EXISTS workflow_nodes (
  node_run_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  run_id UUID NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
  node_id VARCHAR(64) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  task_id UUID REFERENCES tasks(task_id),
  attempts INTEGER NOT NULL DEFAULT 0,
  output_ref JSONB,
  error TEXT,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  UNIQUE (run_id, node_id),
  CONSTRAINT workflow_nodes_status_check
    CHECK (status IN ('PENDING', 'READY', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED'))
);

CREATE INDEX IF NOT EXISTS idx_workflow_nodes_task ON workflow_nodes (task_id) WHERE task_id IS NOT NULL;

-- D45: one planned firing of one schedule. The unique pair is what makes "we already
-- ran the 18:00 period" a fact rather than an inference from timestamps.
CREATE TABLE IF NOT EXISTS schedule_runs (
  schedule_run_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  schedule_id UUID NOT NULL REFERENCES agent_schedules(schedule_id) ON DELETE CASCADE,
  schedule_rev INTEGER NOT NULL DEFAULT 1,
  planned_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PLANNED',
  workflow_run_id UUID REFERENCES workflow_runs(run_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (schedule_id, planned_at),
  CONSTRAINT schedule_runs_status_check
    CHECK (status IN ('PLANNED', 'STARTED', 'COMPLETED', 'SKIPPED', 'MISSED'))
);

-- D96: the independent duty list. §06.4 requires that a missed period be visible even
-- when no trigger row and no task exist, so expectations are enumerated from the
-- campaign's trigger spec instead of from what happened.
CREATE TABLE IF NOT EXISTS expected_runs (
  expected_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  campaign_id UUID NOT NULL REFERENCES campaigns(campaign_id) ON DELETE CASCADE,
  stream_key VARCHAR(64) NOT NULL,
  period_key VARCHAR(64) NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  run_id UUID REFERENCES workflow_runs(run_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, stream_key, period_key),
  CONSTRAINT expected_runs_status_check
    CHECK (status IN ('PENDING', 'BOUND', 'COMPLETED', 'SKIPPED', 'MISSED'))
);

CREATE INDEX IF NOT EXISTS idx_expected_runs_open
  ON expected_runs (due_at)
  WHERE status IN ('PENDING', 'MISSED');

-- D17 columns used by the run engine. A task now names the run and node that created
-- it, so "which goal did this work serve" is answerable without guessing from titles.
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS run_id UUID REFERENCES workflow_runs(run_id),
  ADD COLUMN IF NOT EXISTS node_id VARCHAR(64),
  ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks (run_id) WHERE run_id IS NOT NULL;
