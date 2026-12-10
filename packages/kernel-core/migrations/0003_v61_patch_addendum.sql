-- V6.1 patch addendum, patches 1–3.
--
-- Three database-level constraints that close error classes the application
-- cannot catch on its own: a deleted-agent cascade that loses history, two
-- zones landing on one grid cell, and an embedding whose declared dimension
-- disagrees with its vector.

-- ---------------------------------------------------------------- patch 1 ----
-- Tide clones are archived, never deleted.
--
-- `zone_leases.agent_id`, `tasks.assigned_agent_id` and
-- `campaign_blackboards.author_agent_id` all reference `agents(agent_id)` with
-- the default NO ACTION, so a physical delete raises 23503; and
-- `agent_activation_logs.agent_id` is ON DELETE CASCADE, so even a delete that
-- succeeded would erase the clone's token spend and activation report.
ALTER TABLE agents
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

COMMENT ON COLUMN agents.archived_at IS
    'Soft-archive stamp. A reclaimed tide clone keeps its row so leases, tasks and activation logs stay readable.';

CREATE INDEX IF NOT EXISTS idx_agents_active_roster
    ON agents(role, lifecycle_state)
    WHERE archived_at IS NULL;

-- ---------------------------------------------------------------- patch 2 ----
-- One zone per grid cell.
--
-- The allocator works hard to avoid collisions, but two concurrent builds or a
-- seed inserted twice could still write the same (grid_x, grid_z) and the 3D and
-- pixel scenes would draw two buildings in one cell.
--
-- Existing collisions are repaired first by shifting the later zone one cell
-- right until the pair is unique; the constraint is then added.
DO $$
DECLARE
    dup RECORD;
    shift_by INT;
BEGIN
    FOR dup IN
        SELECT zone_id, grid_x, grid_z, row_number() OVER (PARTITION BY grid_x, grid_z ORDER BY created_at, zone_id) AS rn
          FROM zones
    LOOP
        IF dup.rn > 1 THEN
            shift_by := 2 * (dup.rn - 1);
            UPDATE zones
               SET grid_x = grid_x + shift_by
             WHERE zone_id = dup.zone_id;
        END IF;
    END LOOP;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'zones'::regclass AND conname = 'uq_zones_grid_coords'
    ) THEN
        ALTER TABLE zones ADD CONSTRAINT uq_zones_grid_coords UNIQUE (grid_x, grid_z);
    END IF;
END $$;

-- ---------------------------------------------------------------- patch 3 ----
-- An embedding's declared dimension must match its vector.
--
-- Without this, a code bug can store `embedding_dim = 3072` beside a 1024-long
-- vector; the next `embedding::halfvec(3072)` cast or index build then aborts
-- with "expected 3072 dimensions, not 1024".
--
-- Rows written before this constraint may already disagree, so the check is
-- added NOT VALID and then validated separately: existing bad rows are reported
-- rather than blocking the deploy.
--
-- `embedding_dim IS NOT NULL` is spelled out even though the second branch
-- already compares against it: when `embedding` is set and `embedding_dim` is
-- NULL, `NULL = vector_dims(...)` evaluates to NULL, and a CHECK that evaluates
-- to NULL passes. Without the explicit test the constraint would silently accept
-- exactly the half-written rows it exists to reject.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'memories'::regclass AND conname = 'chk_memories_embedding_dim'
    ) THEN
        ALTER TABLE memories
            ADD CONSTRAINT chk_memories_embedding_dim
            CHECK (
                (embedding IS NULL AND embedding_dim IS NULL)
                OR (
                    embedding IS NOT NULL
                    AND embedding_dim IS NOT NULL
                    AND embedding_dim = vector_dims(embedding)
                )
            ) NOT VALID;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'experience_playbooks'::regclass AND conname = 'chk_playbooks_embedding_dim'
    ) THEN
        ALTER TABLE experience_playbooks
            ADD CONSTRAINT chk_playbooks_embedding_dim
            CHECK (
                (embedding IS NULL AND embedding_dim IS NULL)
                OR (
                    embedding IS NOT NULL
                    AND embedding_dim IS NOT NULL
                    AND embedding_dim = vector_dims(embedding)
                )
            ) NOT VALID;
    END IF;
END $$;
