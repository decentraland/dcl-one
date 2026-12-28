-- Offline only. See DATABASE.md, "Retiring and resuming the queue".
-- Run as the owner in a fresh psql session, with -v queue_action=retire or resume.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';
SELECT set_config('content.queue_action', :'queue_action', true) AS requested_action \gset

-- Exclude writers and a final drain pass before inspecting the queue. A
-- concurrent deploy or drain aborts the operation instead of waiting for it.
LOCK TABLE content.deployments, content.deleter_pending, content.system_properties
    IN SHARE ROW EXCLUSIVE MODE NOWAIT;
DO $transition$
DECLARE
    action text := current_setting('content.queue_action');
    marker text := (SELECT value FROM content.system_properties WHERE key = 'deleter_queue_retired');
BEGIN
    IF action NOT IN ('retire', 'resume') THEN
        RAISE EXCEPTION 'queue_action must be retire or resume';
    END IF;

    -- Reject partial or custom configurations. Resume restores the original
    -- origin-mode triggers and never overwrites replica-only or ALWAYS mode.
    IF NOT (SELECT count(*) = 2 AND bool_and(
               tgenabled::text = CASE WHEN action = 'retire' THEN 'O' ELSE 'D' END
               AND ((tgname = 'deployments_deleter_pending_insert' AND tgtype = 4
                     AND tgfoid = 'content.queue_deleter_pending()'::regprocedure)
                 OR (tgname = 'deployments_deleter_pending_update' AND tgtype = 17
                     AND tgfoid = 'content.queue_deleter_pending_row()'::regprocedure)))
            FROM pg_trigger
            WHERE tgrelid = 'content.deployments'::regclass
              AND tgfoid IN ('content.queue_deleter_pending()'::regprocedure,
                             'content.queue_deleter_pending_row()'::regprocedure)) THEN
        RAISE EXCEPTION 'unexpected deleter queue triggers or mode';
    END IF;

    IF action = 'retire' THEN
        IF marker IS NOT NULL OR NOT EXISTS (
            SELECT FROM content.system_properties WHERE key = 'deleter_repair_version' AND value = '3'
        ) THEN
            RAISE EXCEPTION 'expected completed version 3 repair and no retirement marker';
        END IF;
        IF to_regprocedure('content.unpublish_scene_be255dae6005(text)') IS NOT NULL THEN
            RAISE EXCEPTION 'legacy unpublish function still present';
        END IF;
        IF EXISTS (SELECT FROM content.deleter_pending) THEN
            RAISE EXCEPTION 'drain outstanding queue entries before retirement';
        END IF;
        ALTER TABLE content.deployments DISABLE TRIGGER deployments_deleter_pending_insert;
        ALTER TABLE content.deployments DISABLE TRIGGER deployments_deleter_pending_update;
        INSERT INTO content.system_properties (key, value) VALUES ('deleter_queue_retired', '3');
    ELSE
        IF marker IS DISTINCT FROM '3' THEN
            RAISE EXCEPTION 'missing or unknown deleter queue retirement marker';
        END IF;
        ALTER TABLE content.deployments ENABLE TRIGGER deployments_deleter_pending_insert;
        ALTER TABLE content.deployments ENABLE TRIGGER deployments_deleter_pending_update;
        DELETE FROM content.system_properties WHERE key = 'deleter_queue_retired';
    END IF;
END $transition$;
COMMIT;
