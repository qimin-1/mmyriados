-- Monotonic ordering for device hot state (F18).
--
-- `perception_hot_states` was overwritten by whatever frame arrived last, including a
-- 90-second-old one from the phone's offline queue, which made a stale snapshot look
-- like the current state. `boot_id` identifies the phone process lifetime and
-- `last_seq` orders frames within it; a frame is applied only when it is newer.
ALTER TABLE perception_hot_states ADD COLUMN IF NOT EXISTS boot_id   VARCHAR(64);
ALTER TABLE perception_hot_states ADD COLUMN IF NOT EXISTS last_seq  BIGINT NOT NULL DEFAULT 0;
