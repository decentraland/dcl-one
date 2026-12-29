-- Only a newly initialized usage cursor can attest a manager handover.
ALTER TABLE IF EXISTS credits.usage_index_cursor ADD COLUMN IF NOT EXISTS handover_block bigint;
