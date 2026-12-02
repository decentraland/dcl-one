-- Preserve admitted work while bounding retries across HTTP and recovery replicas.
ALTER TABLE social.livekit_webhook_events
    ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0);
