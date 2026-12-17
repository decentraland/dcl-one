-- Run against the target with the frozen source keys loaded into temporary
-- tables as described in services/catalyst/docs/events.md. Return counts only.
WITH attendance AS (
    SELECT t.action, t.signed_at, l.signed_at AS imported_at,
           t.signed_payload IS NOT DISTINCT FROM l.signed_payload AS unchanged
    FROM pg_temp.source_attendance s
    LEFT JOIN explore.event_attendance_local t USING (event_id, signer)
    LEFT JOIN dcl_migration.event_attendance_loaded l USING (event_id, signer)
), notices AS (
    SELECT s.event_id, t.id, t.metadata->>'eventId' AS stored_event
    FROM pg_temp.source_notices s
    LEFT JOIN social.notifications t
      ON t.address = s.address AND t.type = s.type
     AND t.broadcast_key = 'event-notice:' || s.type || ':' || s.event_id
)
SELECT
    (SELECT count(*) FROM pg_temp.source_events s LEFT JOIN explore.event t ON t.id = s.id
     WHERE t.id IS NULL) AS missing_events,
    (SELECT count(*) FROM pg_temp.source_events s JOIN explore.event t ON t.id = s.id
     WHERE t.raw->>'previous_place_id' IS DISTINCT FROM s.previous_place_id) AS place_history_mismatches,
    (SELECT count(*) FROM explore.event WHERE origin = 'upstream') AS still_mirrored,
    (SELECT count(*) FROM explore.event t WHERE t.origin = 'upstream' AND NOT EXISTS
        (SELECT 1 FROM pg_temp.source_events s WHERE s.id = t.id)) AS mirrors_outside_source,
    (SELECT count(*) FROM attendance WHERE action IS NULL) AS missing_attendance,
    (SELECT count(*) FROM attendance WHERE action IS NOT NULL AND
        (action <> 'going' OR signed_at IS DISTINCT FROM imported_at OR NOT unchanged)) AS review_attendance,
    (SELECT count(*) FROM dcl_migration.event_attendance_loaded l WHERE NOT EXISTS
        (SELECT 1 FROM pg_temp.source_attendance s
         WHERE s.event_id = l.event_id AND s.signer = l.signer)) AS stale_receipts,
    count(*) FILTER (WHERE event_id <> '' AND (id IS NULL OR stored_event IS DISTINCT FROM event_id))
        AS unresolved_notices,
    count(*) FILTER (WHERE event_id IS NULL OR event_id = '') AS keyless_notices
FROM notices;
