SELECT NOT EXISTS (
    SELECT FROM unnest($1::text[],$2::bigint[]) AS p(net,height)
    WHERE NOT EXISTS (SELECT FROM shop.sale_category_scan s
                      WHERE s.network=p.net AND s.contract_address='' AND s.complete)
       OR EXISTS (SELECT FROM shop.sale_category_scan s
                  WHERE s.network=p.net AND NOT s.complete AND s.after_block<=p.height)
       OR EXISTS (SELECT FROM shop.sale_category_dirty d
                  WHERE d.network=p.net AND d.block_number<=p.height)
)
