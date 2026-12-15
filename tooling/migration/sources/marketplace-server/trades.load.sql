CREATE TEMP TABLE stage_asset ON COMMIT DROP AS
SELECT s.id AS trade_id,
       (x ->> 'id')::uuid AS id,
       x ->> 'direction' AS direction,
       (x ->> 'asset_type')::smallint AS asset_type,
       x ->> 'contract_address' AS contract_address,
       x ->> 'beneficiary' AS beneficiary,
       x ->> 'extra' AS extra,
       x ->> 'amount' AS amount,
       x ->> 'token_id' AS token_id,
       x ->> 'item_id' AS item_id,
       (x ->> 'created_at')::timestamptz AT TIME ZONE 'UTC' AS created_at
FROM stage s
CROSS JOIN LATERAL jsonb_array_elements(s.assets) x;

-- Preserve stage and its cursor even when every trade in a batch is rejected.
-- An asset belongs to the signed set. Never promote only part of that set.
CREATE TEMP TABLE rejected_trade ON COMMIT DROP AS
WITH checked AS (
    SELECT x.trade_id, a.id IS NOT NULL AS conflict,
           CASE x.asset_type WHEN 1 THEN x.amount WHEN 2 THEN x.amount
                             WHEN 3 THEN x.token_id WHEN 4 THEN x.item_id END AS val
    FROM stage_asset x
    LEFT JOIN shop.trade_assets a ON a.id = x.id AND a.trade_id <> x.trade_id
)
SELECT trade_id, bool_or(conflict) AS conflict
FROM checked
WHERE conflict OR val IS NULL
   OR val COLLATE "C" !~ '^(0|[1-9][0-9]{0,77})$'
   OR (length(val) = 78 AND val COLLATE "C" >
       '115792089237316195423570985008687907853269984665640564039457584007913129639935')
GROUP BY trade_id;

DO $report$
DECLARE rejected record;
BEGIN
    FOR rejected IN SELECT * FROM rejected_trade ORDER BY trade_id LOOP
        RAISE WARNING 'marketplace-server/trades: skipped trade % (%)', rejected.trade_id,
            CASE WHEN rejected.conflict THEN 'asset id belongs to another trade'
                 ELSE 'unsupported asset or missing or noncanonical uint256 value' END;
    END LOOP;
END $report$;

-- Heads keep upstream ids and become local authority. A trade whose
-- signature is already held under another id is skipped (the node's copy
-- stays); an id held with another signature is left alone. Upstream's V3
-- digest replaces the node's only when upstream has one.
WITH landed AS (
INSERT INTO shop.trades
    (id, network, chain_id, signature, hashed_signature, checks, signer, type,
     expires_at, effective_since, contract, created_at, mirrored_from, mirrored_at, trade_digest)
SELECT s.id, s.network, s.chain_id, s.signature, s.hashed_signature, s.checks, s.signer,
       s.type::shop.trade_type,
       s.expires_at AT TIME ZONE 'UTC', s.effective_since AT TIME ZONE 'UTC',
       s.contract, s.created_at AT TIME ZONE 'UTC', NULL, NULL, s.trade_digest
FROM stage s
WHERE NOT EXISTS (SELECT 1 FROM rejected_trade r WHERE r.trade_id = s.id)
  AND NOT EXISTS (
    SELECT 1 FROM shop.trades t
    WHERE (t.hashed_signature = s.hashed_signature OR t.signature = s.signature) AND t.id <> s.id)
ON CONFLICT (id) DO UPDATE
   SET network = EXCLUDED.network, chain_id = EXCLUDED.chain_id, checks = EXCLUDED.checks,
       signer = EXCLUDED.signer, type = EXCLUDED.type, expires_at = EXCLUDED.expires_at,
       effective_since = EXCLUDED.effective_since, contract = EXCLUDED.contract,
       created_at = EXCLUDED.created_at, mirrored_from = NULL, mirrored_at = NULL,
       trade_digest = COALESCE(EXCLUDED.trade_digest, shop.trades.trade_digest)
 WHERE shop.trades.hashed_signature = EXCLUDED.hashed_signature
RETURNING id
)
DELETE FROM stage_asset x WHERE NOT EXISTS (SELECT 1 FROM landed t WHERE t.id = x.trade_id);

-- A mirrored copy carries the same assets under random ids: replace them
-- with upstream's (the sub-rows cascade).
DELETE FROM shop.trade_assets a
USING (SELECT DISTINCT trade_id FROM stage_asset) st
WHERE a.trade_id = st.trade_id
  AND NOT EXISTS (SELECT 1 FROM stage_asset x WHERE x.id = a.id);

INSERT INTO shop.trade_assets (id, trade_id, direction, asset_type, contract_address, beneficiary, extra, created_at)
SELECT id, trade_id, direction::shop.asset_direction_type, asset_type, contract_address, beneficiary, extra, created_at
FROM stage_asset
ON CONFLICT (id) DO UPDATE
   SET direction = EXCLUDED.direction, asset_type = EXCLUDED.asset_type,
       contract_address = EXCLUDED.contract_address, beneficiary = EXCLUDED.beneficiary,
       extra = EXCLUDED.extra, created_at = EXCLUDED.created_at
 WHERE shop.trade_assets.trade_id = EXCLUDED.trade_id;

INSERT INTO shop.trade_assets_erc20 (asset_id, amount)
SELECT x.id, x.amount::numeric FROM stage_asset x
JOIN shop.trade_assets a ON a.id = x.id AND a.trade_id = x.trade_id
WHERE x.asset_type IN (1, 2)
ON CONFLICT (asset_id) DO UPDATE SET amount = EXCLUDED.amount;

INSERT INTO shop.trade_assets_erc721 (asset_id, token_id)
SELECT x.id, x.token_id FROM stage_asset x
JOIN shop.trade_assets a ON a.id = x.id AND a.trade_id = x.trade_id
WHERE x.asset_type = 3
ON CONFLICT (asset_id) DO UPDATE SET token_id = EXCLUDED.token_id;

INSERT INTO shop.trade_assets_item (asset_id, item_id)
SELECT x.id, x.item_id FROM stage_asset x
JOIN shop.trade_assets a ON a.id = x.id AND a.trade_id = x.trade_id
WHERE x.asset_type = 4
ON CONFLICT (asset_id) DO UPDATE SET item_id = EXCLUDED.item_id;

DROP TABLE rejected_trade, stage_asset;
