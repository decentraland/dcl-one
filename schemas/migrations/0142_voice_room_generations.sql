-- Existing calls and pending cleanup keep using their legacy room names.
-- Installations predating these tables get the canonical shape during creation.
ALTER TABLE IF EXISTS social.private_voice_chats ADD COLUMN IF NOT EXISTS room_generation uuid;
ALTER TABLE IF EXISTS social.community_voice_chat_users ADD COLUMN IF NOT EXISTS room_generation uuid;
ALTER TABLE IF EXISTS social.voice_room_cleanup ADD COLUMN IF NOT EXISTS logical_scope uuid;

-- Keep the admission guard in sync with new installations.
CREATE OR REPLACE FUNCTION social.lock_voice_admission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('voice.room:' || NEW.community_id::text, 0));
    -- An old writer must never split a generated roster with a legacy row.
    -- Reject it rather than issuing a legacy grant for a generated room.
    IF NEW.room_generation IS NULL AND EXISTS (
        SELECT FROM social.community_voice_chat_users
        WHERE community_id = NEW.community_id AND room_generation IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'voice room requires generation-aware admission';
    END IF;
    RETURN NEW;
END
$$;
