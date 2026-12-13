-- Per-request reservation on the daily ledger (F09).
--
-- The router checked the threshold, called the model, then recorded usage. Ten
-- concurrent requests each saw a ledger below its limit and all were sent, so the
-- day could overshoot by the whole concurrency window.
--
-- `reserved_tokens` is the in-flight amount: a request takes a conditional
-- reservation before the call and releases the unused part after settlement. The
-- effective used amount becomes `consumed_tokens + reserved_tokens`.
ALTER TABLE quota_ledgers ADD COLUMN IF NOT EXISTS reserved_tokens BIGINT NOT NULL DEFAULT 0;

-- A reserved row can be found and swept if its process dies mid-call.
CREATE INDEX IF NOT EXISTS idx_quota_ledgers_reserved
    ON quota_ledgers (updated_at)
    WHERE reserved_tokens > 0;
