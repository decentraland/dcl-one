-- Serialize only voice admissions with reusable room deletion. The trigger
-- covers all writers during a rolling upgrade, including an upsert and an
-- older replica. Install late to minimize the DDL lock on existing users.
CREATE FUNCTION social.lock_voice_admission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('voice.room:' || NEW.community_id::text, 0));
    RETURN NEW;
END
$$;

CREATE TRIGGER voice_admission_lock BEFORE INSERT ON social.community_voice_chat_users
FOR EACH ROW EXECUTE FUNCTION social.lock_voice_admission();
