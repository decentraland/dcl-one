-- One network ($1), through the published block ($2). Bound the probes
-- before reading watches. Overflow withholds even if every sampled key is safe.
WITH keys AS MATERIALIZED (
    SELECT contract_address FROM shop.sale_backfill_change WHERE network = $1
    ORDER BY contract_address LIMIT {changes} + 1
), overflow AS (
    SELECT count(*) > {changes} AS exceeded FROM keys
), heights AS MATERIALIZED (
    SELECT c.contract_address,
           (SELECT k.backfill_from_block FROM shop.nft_contract k
            WHERE k.network = $1 AND k.contract_address = c.contract_address) AS current_from,
           (SELECT s.backfill_from_block FROM shop.sale_covered_collection s
            WHERE s.network = $1 AND s.contract_address = c.contract_address) AS covered_from
    FROM keys c WHERE NOT (SELECT exceeded FROM overflow)
), proven AS MATERIALIZED (
    SELECT h.contract_address, creation.block
    FROM heights h
    CROSS JOIN LATERAL (
        SELECT min(e.block_number) AS block FROM shop.collection_event e
        WHERE e.network = $1 AND e.contract_address = h.contract_address AND e.kind = 'proxy_created'
    ) creation
    WHERE h.covered_from IS NULL AND h.current_from <= $2 AND creation.block > $2
      AND EXISTS (
          SELECT FROM shop.chain_cursor f
          WHERE f.indexer = 'collections' AND f.network = $1 AND f.full_history
            AND f.chain_id = (SELECT chain_id FROM shop.chain_cursor WHERE indexer = 'nft' AND network = $1)
            AND f.start_block <= h.current_from AND f.last_block >= creation.block
            AND f.folded_block >= creation.block AND f.last_block_hash IS NOT NULL
            AND f.folded_at BETWEEN timezone('UTC', now()) - interval '30 minutes' AND timezone('UTC', now()) + interval '10 minutes'
            AND f.quarantined_at IS NULL AND f.diverged_at IS NULL AND f.rebuild_requested_at IS NULL
      )
)
SELECT (SELECT block_number FROM shop.sale_publication WHERE network = $1),
       (SELECT late_collections FROM shop.sale_backfill_state WHERE network = $1),
       CASE WHEN (SELECT exceeded FROM overflow) THEN -1
            ELSE min(coalesce(p.block, least(h.current_from, h.covered_from), -1)) END,
       count(h.current_from) - count(h.covered_from),
       {owed},
       (SELECT count(*) > {probes} OR coalesce(bool_or(NOT coalesce(u.created > $2, false)), false)
        FROM (SELECT (SELECT min(e.block_number) FROM shop.collection_event e WHERE e.network = m.network
                      AND e.contract_address = m.contract_address AND e.kind = 'proxy_created'
                      AND EXISTS (SELECT FROM shop.chain_cursor f WHERE f.indexer = 'collections'
                                  AND f.network = m.network AND f.quarantined_at IS NULL
                                  AND f.diverged_at IS NULL)) AS created
              FROM shop.nft_watch_missing m WHERE m.network = $1
                AND m.created_at <= (SELECT n.last_block_time FROM shop.chain_cursor n
                                     WHERE n.indexer = 'nft' AND n.network = $1)
              ORDER BY m.created_at LIMIT {probes} + 1) u)
FROM heights h LEFT JOIN proven p USING (contract_address)
