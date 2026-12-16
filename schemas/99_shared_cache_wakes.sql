-- Install commit hints at the end of the schema object pass. Each trigger
-- holds SHARE ROW EXCLUSIVE on its table until the migration commits.
-- The topic mapping lives in meta.notify_shared_cache in 00_content.sql.

CREATE TRIGGER world_manifest_cache_wake
    AFTER INSERT OR UPDATE OF blob_cid, occupied_count, roads_count, empty_count, fetched_at OR DELETE OR TRUNCATE ON explore.world_manifest
    FOR EACH STATEMENT EXECUTE FUNCTION meta.notify_shared_cache('explorer-manifest-reload');

CREATE TRIGGER index_revision_cache_wake
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON worlds.index_revision
    FOR EACH STATEMENT EXECUTE FUNCTION meta.notify_shared_cache('world-index-reload');

CREATE TRIGGER picks_revision_cache_wake
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON shop.picks_revision
    FOR EACH STATEMENT EXECUTE FUNCTION meta.notify_shared_cache('catalogue-picks-reload');

CREATE TRIGGER withheld_revision_cache_wake
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON camera_reel.withheld_revision
    FOR EACH STATEMENT EXECUTE FUNCTION meta.notify_shared_cache('camera-withheld-reload');

CREATE TRIGGER packs_revision_cache_wake
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON credits.packs_revision
    FOR EACH STATEMENT EXECUTE FUNCTION meta.notify_shared_cache('credits-packs-reload');

-- Take the shared flags, satellite and denylist revision lock last.
CREATE TRIGGER projection_cache_wake
    AFTER INSERT OR UPDATE OR DELETE ON meta.projection_revisions
    FOR EACH ROW EXECUTE FUNCTION meta.notify_shared_cache();
