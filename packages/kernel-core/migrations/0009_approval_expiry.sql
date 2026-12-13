-- Approval expiry (F17).
--
-- An approval had no deadline, so a "23:40 suggestion" could still be approved the
-- next afternoon with no way for the console to say the window had closed. The spec
-- separates a long-lived decision item from a short-lived approval; this column is
-- the short-lived half.
--
-- Null means "no deadline" (the pre-existing behaviour), so existing rows keep
-- working unchanged.
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_approval_pending_expiry
    ON approval_requests (expires_at)
    WHERE status = 'PENDING' AND expires_at IS NOT NULL;
