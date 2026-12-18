-- Existing calls and pending cleanup keep using their legacy room names.
-- Installations predating these tables get the canonical shape during creation.
ALTER TABLE IF EXISTS social.private_voice_chats ADD COLUMN IF NOT EXISTS room_generation uuid;
ALTER TABLE IF EXISTS social.community_voice_chat_users ADD COLUMN IF NOT EXISTS room_generation uuid;
ALTER TABLE IF EXISTS social.voice_room_cleanup ADD COLUMN IF NOT EXISTS logical_scope uuid;
