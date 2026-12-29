-- The index of the recurring events that can need more dates is keyed by the
-- end of the rule. Dropping the old one takes an ACCESS EXCLUSIVE lock on
-- explore.event until the run commits; the object pass creates the current one.
DROP INDEX IF EXISTS explore.event_window_expiry_idx;
