\set ON_ERROR_STOP on
-- Retires the tables of the pre-upgrade curation repair. Run it once, with the
-- administrative role, after every replica runs a binary without the repair and
-- `catalyst schema migrate` recorded step 0154_shop_curation_repair_retired. It
-- refuses without that step, which shows that the new schema was migrated, not
-- that no older replica is left: check that yourself.
--   shop.curation_attestation and its _staged, _height, _log, _covered,
--     _retry and _absent tables: the subgraph scan and its evidence.
--   shop.curation_disagreement: the events the subgraph and the chain
--     disagreed on.
--   shop.curation_recheck: the counts of the pre-strict rows checked again.
--   shop.curation_status: a summary nothing wrote.
--   Two partial indexes only the repair read.
-- An older process that is already running logs warnings and reports unknown
-- curation counts; it writes nothing wrong. An older `serve` that starts after
-- the drop refuses the schema until its own `catalyst schema migrate` creates
-- the tables again, empty. Then run this again, once no older replica is left.
-- It also refuses while an event has no transaction or was resolved before the
-- strict rule: finish the repair with the earlier binary, or rebuild the
-- `collections` index, which stores and resolves every event again.
-- It takes ACCESS EXCLUSIVE on what it drops and, until it commits, on
-- shop.collection_event, shop.collection_event_tx and
-- shop.curation_repair_debt. It locks the first two before the rest, in the
-- order of a rewind and of the curator resolver, so it deadlocks with neither.
-- Reads and writes of those wait behind it, also while it waits for a lock.
-- lock_timeout is 10 s for each lock, not for the run. A timeout changes
-- nothing: run it again.
--   psql "$DATABASE_URL" -X -f schemas/releases/curation-repair-retired.sql
BEGIN;
SET LOCAL lock_timeout = '10s';
DO $$
DECLARE
    owed bigint;
BEGIN
    IF to_regclass('meta.schema_steps') IS NULL THEN
        RAISE EXCEPTION 'not a migrated catalyst database (no meta.schema_steps)';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM meta.schema_steps WHERE step = '0154_shop_curation_repair_retired') THEN
        RAISE EXCEPTION 'run catalyst schema migrate with the binary without the curation repair first';
    END IF;
    LOCK TABLE shop.collection_event, shop.collection_event_tx IN ACCESS EXCLUSIVE MODE;
    -- The events that can be a curation, as `chain_index::curations` reads them
    -- around the block where the chain's item rescues started.
    WITH chain AS (
        SELECT CASE coalesce((SELECT chain_id FROM shop.chain_cursor
                              WHERE indexer = 'collections' AND network = 'matic'), 137)
                   WHEN 137 THEN 20841775 WHEN 80002 THEN 5706678 ELSE 2147483647 END AS start
    ), candidates AS (
        SELECT e.block_number, e.log_index FROM shop.collection_event e, chain
        WHERE e.network = 'matic' AND e.kind = 'set_approved' AND e.block_number < chain.start
        UNION ALL
        SELECT r.block_number, r.log_index FROM chain, (
            SELECT e.block_number, e.log_index, e.kind, e.content_hash,
                   lag(e.content_hash) OVER item AS previous_hash,
                   count(*) FILTER (WHERE e.kind = 'add_item')
                       OVER (item ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS added
            FROM shop.collection_event e
            WHERE e.network = 'matic' AND e.kind IN ('add_item', 'rescue_item')
            WINDOW item AS (PARTITION BY e.contract_address, e.item_id ORDER BY e.block_number, e.log_index)
        ) r
        WHERE r.kind = 'rescue_item'
          AND (r.block_number = chain.start
               OR (r.block_number > chain.start AND r.added > 0
                   AND r.previous_hash IS DISTINCT FROM r.content_hash))
    )
    SELECT count(*) INTO owed
    FROM candidates c LEFT JOIN shop.collection_event_tx x
      ON x.network = 'matic' AND (x.block_number, x.log_index) = (c.block_number, c.log_index)
    WHERE x.network IS NULL OR (x.resolved AND x.curator IS NULL AND NOT x.strict);
    IF owed > 0 THEN
        RAISE EXCEPTION '% curation event(s) still need the repair: finish it with the earlier binary or rebuild the collections index', owed;
    END IF;
END $$;
DROP TABLE IF EXISTS
    shop.curation_attestation_staged, shop.curation_attestation_height, shop.curation_attestation_log,
    shop.curation_attestation_covered, shop.curation_attestation_retry, shop.curation_attestation_absent,
    shop.curation_attestation, shop.curation_disagreement, shop.curation_recheck, shop.curation_status;
DROP INDEX IF EXISTS shop.collection_event_tx_unchecked_idx, shop.curation_repair_rowless_position_idx;
COMMIT;
