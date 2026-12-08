-- The publication ledger's generation: an existing row takes 0 until its
-- next write of a digest draws a value from
-- `ops.file_publication_generation`, which starts at 1. A database without
-- the table gets it whole from the object pass, after the steps.
ALTER TABLE IF EXISTS ops.file_publications
    ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 0;
