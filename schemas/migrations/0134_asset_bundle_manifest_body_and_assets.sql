-- The asset-bundle manifests' body check refuses a NULL beside a value, and
-- the table loses an index no statement uses. The check is added NOT VALID:
-- every new or updated row is checked, and a row written by hand that the
-- older check let through neither fails the step nor is scanned for under its
-- lock; an operator validates it afterwards (DATABASE.md, "File publication
-- ledger workload"). The manifests gain the shared bundle keys each lists
-- (`assets`): a live row already there has none, which reads as listing any
-- bundle, until its next write fills it. The indexes on it come from the
-- object pass. A database without the table gets it whole, validated, from the
-- object pass, after the steps.
ALTER TABLE IF EXISTS ops.asset_bundle_manifests
    DROP CONSTRAINT IF EXISTS asset_bundle_manifests_body_check;
ALTER TABLE IF EXISTS ops.asset_bundle_manifests
    ADD CONSTRAINT asset_bundle_manifests_body_check CHECK (
        (body IS NULL AND sha256 IS NULL AND retired_at IS NOT NULL)
        OR (body IS NOT NULL AND sha256 IS NOT NULL AND retired_at IS NULL
            AND octet_length(body) BETWEEN 1 AND 4194304 AND length(sha256) = 32)
    ) NOT VALID;
DROP INDEX IF EXISTS ops.asset_bundle_manifests_entity_id_idx;
ALTER TABLE IF EXISTS ops.asset_bundle_manifests
    ADD COLUMN IF NOT EXISTS assets text[];
