-- A ledger that carries the withdrawn tombstone column loses its check and its
-- index, so a key whose row was left without a digest can be published again;
-- the column and such rows stay (a step drops no column and deletes no row).
-- The digest check refuses a NULL beside a value. It is added NOT VALID: every
-- new or updated row is checked, and a row written by hand that the older
-- check let through neither fails the step nor is scanned for under its lock;
-- an operator validates it afterwards (DATABASE.md, "File publication ledger
-- workload"). A database without the table gets it whole, validated, from the
-- object pass, after the steps.
ALTER TABLE IF EXISTS ops.file_publications
    DROP CONSTRAINT IF EXISTS file_publications_retired_check;
DROP INDEX IF EXISTS ops.file_publications_retired_at_idx;
ALTER TABLE IF EXISTS ops.file_publications
    DROP CONSTRAINT IF EXISTS file_publications_digest_check;
ALTER TABLE IF EXISTS ops.file_publications
    ADD CONSTRAINT file_publications_digest_check CHECK (
        (sha256 IS NULL AND size IS NULL)
        OR (sha256 IS NOT NULL AND size IS NOT NULL AND length(sha256) = 32 AND size >= 0)
    ) NOT VALID;
