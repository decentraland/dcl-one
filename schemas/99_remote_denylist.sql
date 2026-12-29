-- Install at the end of the additive pass to minimize the time that
-- SHARE ROW EXCLUSIVE delays a concurrent remote denylist publication.
CREATE TRIGGER denylist_remote_projection_insert
    AFTER INSERT ON content.denylist_remote REFERENCING NEW TABLE AS changed_new
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source, id');
CREATE TRIGGER denylist_remote_projection_update
    AFTER UPDATE ON content.denylist_remote REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source, id');
CREATE TRIGGER denylist_remote_projection_delete
    AFTER DELETE ON content.denylist_remote REFERENCING OLD TABLE AS changed_old
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source, id');
CREATE TRIGGER denylist_remote_projection_truncate
    AFTER TRUNCATE ON content.denylist_remote
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source, id');

CREATE TRIGGER denylist_remote_source_projection_insert
    AFTER INSERT ON content.denylist_remote_source REFERENCING NEW TABLE AS changed_new
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source');
CREATE TRIGGER denylist_remote_source_projection_update
    AFTER UPDATE ON content.denylist_remote_source REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source');
CREATE TRIGGER denylist_remote_source_projection_delete
    AFTER DELETE ON content.denylist_remote_source REFERENCING OLD TABLE AS changed_old
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source');
CREATE TRIGGER denylist_remote_source_projection_truncate
    AFTER TRUNCATE ON content.denylist_remote_source
    FOR EACH STATEMENT EXECUTE FUNCTION meta.advance_projection_revision('content-denylist-remote', 'source');
