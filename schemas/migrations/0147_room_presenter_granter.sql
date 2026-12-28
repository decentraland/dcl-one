-- Roles given before this column keep no granter.
ALTER TABLE IF EXISTS social.room_presenters ADD COLUMN IF NOT EXISTS granted_by text;
