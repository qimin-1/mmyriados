-- Event claim bookkeeping (F10).
--
-- `stale-events` judged staleness by `created_at`, so a long-waiting event that had
-- just been claimed looked stale and was reset under its running handler. The queue
-- also had no way to say which claimant owns a PROCESSING row, so a late process
-- could complete an event a newer one had already taken.
--
-- Additive and nullable: an un-upgraded process keeps running (Expand step).
ALTER TABLE event_queue ADD COLUMN IF NOT EXISTS claimed_at    TIMESTAMPTZ;
ALTER TABLE event_queue ADD COLUMN IF NOT EXISTS claim_owner   VARCHAR(64);
ALTER TABLE event_queue ADD COLUMN IF NOT EXISTS claim_generation INTEGER NOT NULL DEFAULT 0;

-- The sweep reads "PROCESSING rows whose claim is older than N seconds".
CREATE INDEX IF NOT EXISTS idx_event_queue_claimed
    ON event_queue (claimed_at)
    WHERE status = 'PROCESSING';
