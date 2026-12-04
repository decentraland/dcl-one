-- Preserve admitted work while bounding retries across HTTP and recovery replicas.
ALTER TABLE IF EXISTS social.livekit_webhook_events
    ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0);
