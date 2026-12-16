-- Run in a fresh psql session. The default is a read-only audit.
-- For offline recovery see DATABASE.md, "The deleter queue".
\set ON_ERROR_STOP on
\if :{?repair_count}
BEGIN;
SET LOCAL lock_timeout = '2s';
-- snapshot_gen::SNAPSHOT_ROWS_LOCK. Take it before any table locks.
DO $guard$
BEGIN
    IF NOT pg_try_advisory_xact_lock(x'636f6e74656e7473'::bigint) THEN
        RAISE EXCEPTION 'snapshot publication in progress';
    END IF;
END $guard$;
LOCK TABLE content.deployments, content.active_pointers, content.snapshots
    IN SHARE ROW EXCLUSIVE MODE NOWAIT;
\else
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL lock_timeout = '2s';
-- An absent queue and an empty queue have different operational meanings.
SELECT to_regclass('content.deleter_pending') IS NOT NULL AS has_queue \gset
\if :has_queue
SELECT count(*) AS pending FROM content.deleter_pending \gset
\else
\set pending NULL
\endif
\endif

-- Group repeated pointers before taking the next distinct position in a
-- chain. Two deployments at the same position have no defined tie-breaker.
WITH links AS (
    SELECT DISTINCT d.id, d.entity_type, d.entity_timestamp, lower(d.entity_id) AS eid,
           d.deleter_deployment, p.pointer
    FROM content.deployments d CROSS JOIN LATERAL unnest(d.entity_pointers) p(pointer)
    WHERE p.pointer IS NOT NULL
), pairs AS (
    SELECT id, deleter_deployment,
           lead(id) OVER w AS next_id,
           lead(entity_timestamp) OVER w AS next_ts,
           lead(eid) OVER w AS next_eid,
           (entity_timestamp, eid) = (lead(entity_timestamp) OVER w, lead(eid) OVER w) AS tied
    FROM links
    WINDOW w AS (PARTITION BY entity_type, pointer ORDER BY entity_timestamp, eid)
), successors AS (
    -- Different pointers can also lead to distinct entities with equal
    -- timestamp and case-folded id. Repeated links to one entity are safe.
    SELECT DISTINCT ON (id) id, deleter_deployment, next_id,
           min(next_id) OVER peers <> max(next_id) OVER peers AS tied_successors
    FROM pairs
    WHERE next_id IS NOT NULL AND NOT tied
    WINDOW peers AS (PARTITION BY id, next_ts, next_eid)
    ORDER BY id, next_ts, next_eid
), ambiguity AS (
    SELECT (SELECT count(*) FROM pairs WHERE tied)
         + (SELECT count(*) FROM successors WHERE tied_successors) AS n
)
\if :{?repair_count}
, superseded AS (
    UPDATE content.deployments d SET deleter_deployment = s.next_id
    FROM successors s
    WHERE d.id = s.id AND d.deleter_deployment IS NULL
    RETURNING d.entity_id, d.entity_timestamp
), cleared AS (
    DELETE FROM content.active_pointers p USING superseded s
    WHERE p.entity_id = s.entity_id
    RETURNING 1
), invalidated AS (
    UPDATE content.snapshots w SET outdated = true
    WHERE EXISTS (SELECT FROM superseded s
                  WHERE s.entity_timestamp BETWEEN w.init_timestamp AND w.end_timestamp)
    RETURNING 1
)
SELECT (SELECT count(*) FROM superseded) AS repaired,
       (SELECT count(*) FROM cleared) AS cleared,
       (SELECT count(*) FROM invalidated) AS invalidated,
       (SELECT count(*) FROM superseded) = :'repair_count'::bigint
           AND (SELECT n FROM ambiguity) = 0 AS matches_audit
\gset
\if :matches_audit
INSERT INTO content.system_properties AS p (key, value)
SELECT 'deleter_repair_runs', '1' WHERE :repaired > 0
ON CONFLICT (key) DO UPDATE SET value = (p.value::bigint + 1)::text;
COMMIT;
\echo repaired :repaired cleared :cleared invalidated :invalidated
\else
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'count changed or ambiguous pointer order, repeat the audit'; END $$;
\endif
\else
SELECT count(*) FILTER (WHERE deleter_deployment IS NULL) AS active_with_successor,
       count(*) FILTER (WHERE deleter_deployment <> next_id) AS different_stored_successor,
       (SELECT n FROM ambiguity) AS ambiguous_links,
       (SELECT value FROM content.system_properties WHERE key = 'deleter_repair_version') AS repair_version,
       to_regprocedure('content.unpublish_scene_be255dae6005(text)') IS NOT NULL AS legacy_unpublish,
       :pending::bigint AS pending_rows,
       (SELECT count(*) FROM pg_trigger
        WHERE tgrelid = 'content.deployments'::regclass
          AND tgname IN ('deployments_deleter_pending_insert', 'deployments_deleter_pending_update')
          AND tgenabled <> 'D') AS enabled_queue_triggers,
       (SELECT count(*) FROM content.active_pointers p
        LEFT JOIN content.deployments d ON d.entity_id = p.entity_id
        WHERE d.id IS NULL OR d.deleter_deployment IS NOT NULL) AS stale_pointers
FROM successors;
ROLLBACK;
\endif
