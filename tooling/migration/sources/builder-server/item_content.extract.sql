SELECT i.id AS item_id,
       f.key AS file,
       f.value AS hash,
       i.eth_address AS owner,
       (f.position - 1)::integer AS position,
       i.updated_at AS item_updated_at
FROM items i
LEFT JOIN LATERAL (
    SELECT content_hash
    FROM item_curations
    WHERE item_id = i.id
    ORDER BY created_at DESC, id DESC
    LIMIT 1
) ic ON true
CROSS JOIN LATERAL json_each_text(CASE WHEN json_typeof(i.contents) = 'object' THEN i.contents ELSE '{}'::json END)
     WITH ORDINALITY AS f(key, value, position)
WHERE NOT (i.blockchain_item_id IS NULL AND ic.content_hash IS NULL
           AND (right(f.key, 1) = '/' OR f.value = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'))
