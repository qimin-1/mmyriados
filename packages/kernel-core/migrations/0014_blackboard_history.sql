-- Shared blackboard with retained history (V7.2 §04.2, D14).
--
-- `campaign_blackboards` held one row per key: the current value, no source, no scope,
-- no history. §04.2 requires each key to carry its source, updater, version and
-- visibility, and says conflicting edits keep both versions for merging. This adds the
-- missing columns plus a history table that records every version.
--
-- Existing rows are backfilled as version 1 of their own history so the history view is
-- complete from the first read.

ALTER TABLE campaign_blackboards
  ADD COLUMN IF NOT EXISTS source_ref JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS visibility VARCHAR(16) NOT NULL DEFAULT 'CAMPAIGN',
  ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'FACT';

ALTER TABLE campaign_blackboards DROP CONSTRAINT IF EXISTS campaign_blackboards_visibility_check;
ALTER TABLE campaign_blackboards
  ADD CONSTRAINT campaign_blackboards_visibility_check
  CHECK (visibility IN ('CAMPAIGN', 'MINISTRY', 'PRIVATE'));

ALTER TABLE campaign_blackboards DROP CONSTRAINT IF EXISTS campaign_blackboards_kind_check;
ALTER TABLE campaign_blackboards
  ADD CONSTRAINT campaign_blackboards_kind_check
  CHECK (kind IN ('FACT', 'OPINION'));

CREATE TABLE IF NOT EXISTS campaign_blackboard_history (
  history_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  blackboard_id UUID NOT NULL REFERENCES campaign_blackboards(blackboard_id) ON DELETE CASCADE,
  campaign_id UUID NOT NULL REFERENCES campaigns(campaign_id) ON DELETE CASCADE,
  entry_key VARCHAR(128) NOT NULL,
  version_num INTEGER NOT NULL,
  author_agent_id VARCHAR(64) NOT NULL,
  content_json JSONB NOT NULL,
  source_ref JSONB NOT NULL DEFAULT '{}'::jsonb,
  visibility VARCHAR(16) NOT NULL DEFAULT 'CAMPAIGN',
  kind VARCHAR(16) NOT NULL DEFAULT 'FACT',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (blackboard_id, version_num)
);

CREATE INDEX IF NOT EXISTS idx_blackboard_history_entry
  ON campaign_blackboard_history (campaign_id, entry_key, version_num DESC);

INSERT INTO campaign_blackboard_history
  (blackboard_id, campaign_id, entry_key, version_num, author_agent_id,
   content_json, source_ref, visibility, kind, recorded_at)
SELECT blackboard_id, campaign_id, entry_key, version_num, author_agent_id,
       content_json, source_ref, visibility, kind, updated_at
  FROM campaign_blackboards
ON CONFLICT (blackboard_id, version_num) DO NOTHING;
