-- 5-level dossier tree: one node per logical path.
--
-- `archive_dossier_nodes` had no unique key on `hierarchy_path`, so the
-- read-then-insert in `archives-tree.ts` / `worker-dossier.ts` could create two
-- nodes for the same logical entry under concurrency; later lookups then picked an
-- arbitrary row and the tree showed duplicates.
--
-- The index is partial on the non-null path so rows that carry only a dossier_id
-- are unaffected.
CREATE UNIQUE INDEX IF NOT EXISTS uq_dossier_hierarchy_path
    ON archive_dossier_nodes (hierarchy_path)
    WHERE hierarchy_path IS NOT NULL;
