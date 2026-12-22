-- What the asset-bundle holding sweep (`ab_cdn`) would retire now. Read only.
-- A pass retires at most 1,000 keys, one pass an hour. No rows: nothing would
-- be retired. Not counted: shared bundles only a denied entity's manifest
-- lists, and entities denied by a remote list, which only a process holds.
WITH stored AS (
    SELECT 'manifests' AS kind, entity_id, octet_length(body)::bigint AS bytes
    FROM ops.asset_bundle_manifests
    WHERE retired_at IS NULL
    UNION ALL
    -- `LOD/…/<entityId>_…` and `v<n>/<entityId>/…`, as `Kind::of` reads a key.
    SELECT 'files',
           CASE WHEN key LIKE 'LOD/%' THEN substring(key FROM '([^/_]*)_[^/]*$')
                ELSE split_part(key, '/', 2) END,
           size
    FROM ops.file_publications
    WHERE namespace = 'asset-bundles' AND sha256 IS NOT NULL
      AND key NOT LIKE 'LOD/lod-reuse/%' AND key NOT LIKE 'manifest/%'
      AND (key LIKE 'LOD/%' OR key LIKE '%/%/%')
), named AS (
    SELECT * FROM stored
    WHERE kind = 'manifests' OR (length(entity_id) <= 100 AND entity_id COLLATE "C"
          ~ '^(Qm[1-9A-HJ-NP-Za-km-z]{44}|ba[a-z2-7]{56,})$')
)
SELECT kind, count(*) AS keys, sum(bytes)::bigint AS bytes
FROM named n
WHERE EXISTS (SELECT 1 FROM content.deployments WHERE deleter_deployment IS NULL)
  AND (NOT (NOT EXISTS (SELECT 1 FROM content.denylist WHERE id = n.entity_id)
            AND (EXISTS (SELECT 1 FROM content.deployments
                         WHERE entity_id = n.entity_id AND deleter_deployment IS NULL)
                 OR EXISTS (SELECT 1 FROM worlds.world_scenes s
                            JOIN worlds.worlds w ON w.name = s.world_name
                            WHERE s.entity_id = n.entity_id AND w.blocked_since IS NULL)))
       AND (EXISTS (SELECT 1 FROM content.denylist WHERE id = n.entity_id)
            OR (EXISTS (SELECT 1 FROM worlds.world_scenes)
                AND NOT EXISTS (SELECT 1 FROM worlds.mirror_passes
                                WHERE mirror = 'scenes'
                                  AND (pass_completed_at IS NULL OR cursor IS NOT NULL)))))
GROUP BY kind
ORDER BY kind;
