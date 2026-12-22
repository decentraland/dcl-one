-- This step sees the full source set. A missing source table or a wrong
-- connection must not silently remove every imported subscription.
DO $empty$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM stage)
     AND current_setting('dcl_migration.allow_empty', true) IS DISTINCT FROM 'on'
     AND EXISTS (SELECT 1 FROM dcl_migration.event_subscription_loaded) THEN
    RAISE EXCEPTION 'events/profile_subscription: upstream lists no subscriptions. Verify the source before using --allow-empty events/profile_subscription';
  END IF;
END $empty$;

-- Retire the receipt even when a local edit or deletion now owns the endpoint.
WITH gone AS (
    DELETE FROM dcl_migration.event_subscription_loaded l
    WHERE NOT EXISTS (SELECT 1 FROM stage s
                      WHERE sha256(convert_to(s.endpoint, 'UTF8')) = l.endpoint_hash)
    RETURNING endpoint_hash, row_hash
)
DELETE FROM explore.event_profile_subscriptions t USING gone g
WHERE sha256(convert_to(t.endpoint, 'UTF8')) = g.endpoint_hash
  AND sha256(convert_to(to_jsonb(t)::text, 'UTF8')) = g.row_hash;

-- Refresh only our own unchanged rows. A receipt without a target row
-- records a local deletion while the source still lists that endpoint.
WITH imported AS (
    INSERT INTO explore.event_profile_subscriptions AS t (endpoint, "user", p256dh, auth)
    SELECT s.endpoint, s."user", s.p256dh, s.auth
    FROM stage s
    LEFT JOIN dcl_migration.event_subscription_loaded l
      ON l.endpoint_hash = sha256(convert_to(s.endpoint, 'UTF8'))
    WHERE l.endpoint_hash IS NULL OR EXISTS (
        SELECT 1 FROM explore.event_profile_subscriptions p WHERE p.endpoint = s.endpoint)
    ON CONFLICT (endpoint) DO UPDATE SET
        "user" = EXCLUDED."user", p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
    WHERE EXISTS (
        SELECT 1 FROM dcl_migration.event_subscription_loaded r
        WHERE r.endpoint_hash = sha256(convert_to(t.endpoint, 'UTF8'))
          AND r.row_hash = sha256(convert_to(to_jsonb(t)::text, 'UTF8')))
    RETURNING sha256(convert_to(t.endpoint, 'UTF8')) AS endpoint_hash,
              sha256(convert_to(to_jsonb(t)::text, 'UTF8')) AS row_hash
)
INSERT INTO dcl_migration.event_subscription_loaded (endpoint_hash, row_hash)
SELECT endpoint_hash, row_hash FROM imported
ON CONFLICT (endpoint_hash) DO UPDATE SET row_hash = EXCLUDED.row_hash;
