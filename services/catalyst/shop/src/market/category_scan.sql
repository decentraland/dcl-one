-- A missing standing row represents a whole-network scan on upgraded databases.
WITH scans AS (
    SELECT network,contract_address,scope,asset_id,after_block,after_log,complete FROM shop.sale_category_scan s WHERE s.network=$1 AND NOT s.complete AND after_block<=$3
    UNION ALL SELECT $1,'','contract',-1,-1,-1,false WHERE NOT EXISTS (
        SELECT FROM shop.sale_category_scan WHERE network=$1 AND contract_address='')
)
SELECT contract_address,scope,asset_id::text,after_block,after_log FROM scans ORDER BY contract_address,scope,asset_id LIMIT $2
