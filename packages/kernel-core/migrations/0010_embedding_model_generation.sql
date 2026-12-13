-- Which model produced each stored vector (F23).
--
-- Backfill used to select only rows with a NULL vector or a different dimension, so
-- switching to another model with the SAME dimension left every vector in place: the
-- index then mixed two semantically different spaces. Recording the model id makes
-- "this vector is from an older generation" observable and selectable.
ALTER TABLE memories            ADD COLUMN IF NOT EXISTS embedding_model VARCHAR(128);
ALTER TABLE experience_playbooks ADD COLUMN IF NOT EXISTS embedding_model VARCHAR(128);
