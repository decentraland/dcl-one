SELECT x.address, d.entity_id,
       NULLIF(trim(d.entity_metadata->'v'->'avatars'->0->>'name'), '') AS name,
       d.entity_metadata->'v'->'avatars'->0->'avatar'->'snapshots'->>'face256' AS face,
       EXISTS (
           SELECT FROM (
               -- Seek the indexed label before checking the owner. A creator can hold
               -- thousands of NFTs. Keep the case-sensitive profile claim comparison.
               SELECT n.owner, n.ens_subdomain FROM shop.nft n
               WHERE n.ens_subdomain IS NOT NULL AND lower(n.ens_subdomain) =
                     lower(d.entity_metadata->'v'->'avatars'->0->>'name')
               OFFSET 0
           ) candidate
           WHERE candidate.owner = x.address AND candidate.ens_subdomain =
                 d.entity_metadata->'v'->'avatars'->0->>'name'
       ) AS claimed
FROM unnest($1::text[]) x(address)
JOIN content.active_pointers ap ON ap.pointer = x.address
JOIN content.deployments d ON d.entity_id = ap.entity_id
WHERE EXISTS (SELECT FROM shop.items i WHERE lower(i.creator) = x.address
                AND i.search_is_collection_approved)
