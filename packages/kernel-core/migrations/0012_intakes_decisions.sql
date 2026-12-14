-- Requests that arrive before a zone can serve them, and decisions that wait for the owner
-- (V7.2 §04.4 / §02.5 / D86 / D92).
--
-- Neither existed as a table. A request with no matching capability simply failed, and a
-- "decide tomorrow morning" suggestion had nowhere to live except an approval that
-- expired. These two tables give each a durable identity, a revision and a guarded
-- state machine that the routes below drive.

CREATE TABLE IF NOT EXISTS service_intakes (
  intake_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  /** Stable business key: the same source event cannot open two intakes. */
  source_key TEXT NOT NULL UNIQUE,
  source_kind VARCHAR(24) NOT NULL,
  source_ref JSONB NOT NULL DEFAULT '{}'::jsonb,
  /** §04.5: one child per required capability slot, one parent per request. */
  parent_intake_id UUID REFERENCES service_intakes(intake_id) ON DELETE CASCADE,
  node_key VARCHAR(64),
  slot_key VARCHAR(64),
  requirement_rev INTEGER NOT NULL DEFAULT 1,
  status VARCHAR(24) NOT NULL DEFAULT 'RECEIVED',
  raw_request TEXT NOT NULL,
  normalized_request JSONB NOT NULL DEFAULT '{}'::jsonb,
  owner_ref VARCHAR(64),
  campaign_id UUID REFERENCES campaigns(campaign_id),
  task_id UUID REFERENCES tasks(task_id),
  /** Why it waits: capability, authorization, input, or a named reason. */
  blocker JSONB NOT NULL DEFAULT '{}'::jsonb,
  next_review_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT service_intakes_status_check CHECK (status IN (
    'RECEIVED', 'NEEDS_INPUT', 'WAITING_CAPABILITY', 'WAITING_AUTH',
    'READY', 'BOUND', 'CANCELLED', 'SUPERSEDED', 'EXPIRED'
  )),
  CONSTRAINT service_intakes_source_check CHECK (source_kind IN ('OWNER_CHAT', 'API', 'SCHEDULE', 'EDGE', 'WAR_ROOM'))
);

CREATE INDEX IF NOT EXISTS idx_service_intakes_open
  ON service_intakes (updated_at DESC)
  WHERE status NOT IN ('BOUND', 'CANCELLED', 'SUPERSEDED', 'EXPIRED');

CREATE INDEX IF NOT EXISTS idx_service_intakes_parent
  ON service_intakes (parent_intake_id)
  WHERE parent_intake_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS decision_items (
  decision_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  /** Stable key for the same subject and purpose, so two channels merge into one item. */
  source_key TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,
  subject_ref JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_ref JSONB NOT NULL DEFAULT '{}'::jsonb,
  responsible_ref VARCHAR(64),
  /** What would be approved: agent, zone, risk, summary and frozen arguments. */
  proposed_action JSONB NOT NULL DEFAULT '{}'::jsonb,
  /** The real business deadline. A reminder never extends it. */
  business_deadline TIMESTAMPTZ,
  next_reminder_at TIMESTAMPTZ,
  status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  approval_id UUID REFERENCES approval_requests(approval_id),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT decision_items_status_check CHECK (status IN (
    'OPEN', 'APPROVAL_PENDING', 'CLOSED', 'EXPIRED', 'WITHDRAWN'
  ))
);

CREATE INDEX IF NOT EXISTS idx_decision_items_open
  ON decision_items (COALESCE(business_deadline, next_reminder_at) ASC)
  WHERE status IN ('OPEN', 'APPROVAL_PENDING');
