-- Whether a pass has more to do than renew the publication of network $1 at
-- block $2, with every input folded through $3. The window's logs are those a
-- reader takes up to the published block, sales or not. The retries are due as
-- `settlements` and `creators` select them.
SELECT EXISTS (SELECT FROM shop.nft_event WHERE network=$1 AND block_number>$2 AND block_number<=$3)
    OR EXISTS (SELECT FROM shop.sale_event WHERE network=$1 AND block_number>$2 AND block_number<=$3)
    OR EXISTS (SELECT FROM shop.trade_event WHERE network=$1 AND block_number>$2 AND block_number<=$3)
    OR EXISTS (SELECT FROM shop.collection_event WHERE network=$1 AND block_number>$2 AND block_number<=$3)
    OR EXISTS (SELECT FROM shop.store_sale_line WHERE $1='matic' AND block_number>$2 AND block_number<=$3)
    OR EXISTS (SELECT FROM shop.name_purchase WHERE $1='ethereum' AND block_number>$2 AND block_number<=$3)
    OR EXISTS (SELECT FROM land_authz.authz_event WHERE $1='ethereum' AND kind='transfer' AND block_number>$2 AND block_number<=$3)
    -- A retry is due when the first entry of its pending index is. An EXISTS
    -- here can be planned as a scan of the table that expects an early match.
    OR coalesce((SELECT receipt_attempted_at IS NULL OR receipt_attempted_at<timezone('UTC',now()) - interval '5 minutes'
        FROM shop.sale_execution WHERE network=$1 AND NOT receipt_read
        ORDER BY receipt_attempted_at NULLS FIRST,block_number LIMIT 1),false)
    OR coalesce((SELECT creator_attempted_at IS NULL OR creator_attempted_at<timezone('UTC',now()) - interval '5 minutes'
        FROM shop.sale_execution WHERE network=$1 AND $1='matic' AND kind='store' AND NOT creator_checked
        ORDER BY creator_attempted_at NULLS FIRST,block_number LIMIT 1),false)
    OR NOT EXISTS (SELECT FROM shop.sale_publication p JOIN shop.sale_exclusion_coverage c USING(network,block_number,generation)
        WHERE p.network=$1)
    -- Published creator standings answer only while they cover every change.
    -- Withdrawn ones wait for the next full pass.
    OR EXISTS (SELECT FROM shop.creator_rail_publication r WHERE r.network=$1 AND r.window_start IS NOT NULL
        AND r.changes IS DISTINCT FROM (SELECT coalesce(jsonb_object_agg(slot,changed::text),'{}')
            FROM shop.creator_rail_change WHERE network=$1))
