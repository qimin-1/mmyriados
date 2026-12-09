-- 0002: per-task borrowed skill ids (spec §3.3 slot 2 is a per-task allowance).
--
-- Deployment note: `ADD COLUMN IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`
-- keep this migration idempotent, so a database that was hand-patched before
-- this file existed still applies cleanly.

ALTER TABLE task_checkpoints
    ADD COLUMN IF NOT EXISTS borrowed_skill_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN task_checkpoints.borrowed_skill_ids IS
    'Skill ids this task borrowed via borrow_skill; slot 2 loads only these.';

-- Slot 2 lookups and the "who borrowed what" audit both filter by containment.
CREATE INDEX IF NOT EXISTS idx_task_checkpoints_borrowed_skills
    ON task_checkpoints USING gin (borrowed_skill_ids);
