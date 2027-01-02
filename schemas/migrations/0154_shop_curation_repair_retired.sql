-- Records that this layout has no curation repair. Nothing changes: the
-- repair's tables stay until schemas/releases/curation-repair-retired.sql,
-- which requires this step.
COMMENT ON TABLE shop.mirror_state IS NULL;
