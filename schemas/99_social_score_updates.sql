-- At most one outstanding score calculation per community. A deleted
-- community can still have a pending deletion from its cascading children.
-- The next score pass discards it, so this relation has no parent FK.
CREATE TABLE social.community_score_updates (
    community_id uuid PRIMARY KEY,
    revision bigint GENERATED ALWAYS AS IDENTITY
);

-- The common one-row edit uses a cached statement. Order both IDs on
-- reparenting. A new revision protects an edit committed between a score
-- read and its acknowledgement.
CREATE FUNCTION social.queue_community_scores() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        INSERT INTO social.community_score_updates(community_id)
        SELECT id FROM social.communities WHERE origin='local' AND active ORDER BY id
        ON CONFLICT (community_id) DO UPDATE SET revision = DEFAULT;
    ELSIF TG_OP = 'UPDATE' THEN
        INSERT INTO social.community_score_updates(community_id)
        SELECT DISTINCT id FROM unnest(ARRAY[OLD.community_id, NEW.community_id]) ids(id) ORDER BY id
        ON CONFLICT (community_id) DO UPDATE SET revision = DEFAULT;
    ELSE
        INSERT INTO social.community_score_updates(community_id)
        VALUES (CASE WHEN TG_OP = 'DELETE' THEN OLD.community_id ELSE NEW.community_id END)
        ON CONFLICT (community_id) DO UPDATE SET revision = DEFAULT;
    END IF;
    RETURN NULL;
END;
$$;

CREATE FUNCTION social.queue_community_score() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO social.community_score_updates(community_id) VALUES (NEW.id)
    ON CONFLICT (community_id) DO UPDATE SET revision = DEFAULT;
    RETURN NULL;
END;
$$;

-- Install after the new relations and functions. The calculated score
-- itself never requeues a community.
CREATE TRIGGER community_score_created AFTER INSERT ON social.communities
    FOR EACH ROW WHEN (NEW.origin='local' AND NEW.active)
    EXECUTE FUNCTION social.queue_community_score();
CREATE TRIGGER community_score_changed AFTER UPDATE OF id, origin, active, description, created_at,
    ranking_events_count, ranking_events_total_attendees, ranking_photos_count,
    ranking_streams_count, ranking_streams_total_participants ON social.communities
    FOR EACH ROW WHEN (NEW.origin='local' AND NEW.active AND
        (OLD.id, OLD.origin, OLD.active, OLD.description, OLD.created_at,
         OLD.ranking_events_count, OLD.ranking_events_total_attendees, OLD.ranking_photos_count,
         OLD.ranking_streams_count, OLD.ranking_streams_total_participants)
        IS DISTINCT FROM
        (NEW.id, NEW.origin, NEW.active, NEW.description, NEW.created_at,
         NEW.ranking_events_count, NEW.ranking_events_total_attendees, NEW.ranking_photos_count,
         NEW.ranking_streams_count, NEW.ranking_streams_total_participants))
    EXECUTE FUNCTION social.queue_community_score();

CREATE TRIGGER score_posts_membership AFTER INSERT OR DELETE ON social.community_posts
    FOR EACH ROW EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_posts_update AFTER UPDATE OF community_id ON social.community_posts
    FOR EACH ROW WHEN (OLD.community_id IS DISTINCT FROM NEW.community_id)
    EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_posts_truncate AFTER TRUNCATE ON social.community_posts
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();

CREATE TRIGGER score_places_membership AFTER INSERT OR DELETE ON social.community_places
    FOR EACH ROW EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_places_update AFTER UPDATE OF community_id ON social.community_places
    FOR EACH ROW WHEN (OLD.community_id IS DISTINCT FROM NEW.community_id)
    EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_places_truncate AFTER TRUNCATE ON social.community_places
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();

CREATE TRIGGER score_thumbnails_membership AFTER INSERT OR DELETE ON social.community_thumbnails
    FOR EACH ROW EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_thumbnails_update AFTER UPDATE OF community_id ON social.community_thumbnails
    FOR EACH ROW WHEN (OLD.community_id IS DISTINCT FROM NEW.community_id)
    EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_thumbnails_truncate AFTER TRUNCATE ON social.community_thumbnails
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();
