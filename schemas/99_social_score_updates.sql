-- Communities whose score inputs changed since they were last scored.
-- Append-only, so a writer waits for no other writer and not for the scorer,
-- which deletes the marks its own snapshot sees. A deleted community can
-- leave marks from its cascading children, so there is no parent FK; the next
-- pass drops them.
CREATE TABLE social.community_score_updates (
    community_id uuid NOT NULL,
    id bigint GENERATED ALWAYS AS IDENTITY,
    CONSTRAINT community_score_updates_pkey PRIMARY KEY (community_id, id)
);

-- One mark per community and statement, whatever the statement's row count.
-- Every trigger names its transition table `changed`.
CREATE FUNCTION social.queue_community_scores() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO social.community_score_updates(community_id)
    SELECT DISTINCT community_id FROM changed;
    RETURN NULL;
END;
$$;

CREATE FUNCTION social.queue_moved_community_scores() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO social.community_score_updates(community_id)
    VALUES (OLD.community_id), (NEW.community_id);
    RETURN NULL;
END;
$$;

CREATE FUNCTION social.queue_all_community_scores() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO social.community_score_updates(community_id)
    SELECT id FROM social.communities WHERE origin='local' AND active;
    RETURN NULL;
END;
$$;

CREATE FUNCTION social.queue_community_score() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO social.community_score_updates(community_id) VALUES (NEW.id);
    RETURN NULL;
END;
$$;

-- The calculated score itself never marks a community.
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

CREATE TRIGGER score_posts_added AFTER INSERT ON social.community_posts
    REFERENCING NEW TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_posts_removed AFTER DELETE ON social.community_posts
    REFERENCING OLD TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_posts_moved AFTER UPDATE OF community_id ON social.community_posts
    FOR EACH ROW WHEN (OLD.community_id IS DISTINCT FROM NEW.community_id)
    EXECUTE FUNCTION social.queue_moved_community_scores();
CREATE TRIGGER score_posts_truncated AFTER TRUNCATE ON social.community_posts
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_all_community_scores();

CREATE TRIGGER score_places_added AFTER INSERT ON social.community_places
    REFERENCING NEW TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_places_removed AFTER DELETE ON social.community_places
    REFERENCING OLD TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_places_moved AFTER UPDATE OF community_id ON social.community_places
    FOR EACH ROW WHEN (OLD.community_id IS DISTINCT FROM NEW.community_id)
    EXECUTE FUNCTION social.queue_moved_community_scores();
CREATE TRIGGER score_places_truncated AFTER TRUNCATE ON social.community_places
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_all_community_scores();

CREATE TRIGGER score_thumbnails_added AFTER INSERT ON social.community_thumbnails
    REFERENCING NEW TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_thumbnails_removed AFTER DELETE ON social.community_thumbnails
    REFERENCING OLD TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_community_scores();
CREATE TRIGGER score_thumbnails_moved AFTER UPDATE OF community_id ON social.community_thumbnails
    FOR EACH ROW WHEN (OLD.community_id IS DISTINCT FROM NEW.community_id)
    EXECUTE FUNCTION social.queue_moved_community_scores();
CREATE TRIGGER score_thumbnails_truncated AFTER TRUNCATE ON social.community_thumbnails
    FOR EACH STATEMENT EXECUTE FUNCTION social.queue_all_community_scores();
