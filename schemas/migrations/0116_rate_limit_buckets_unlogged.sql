-- The shared rate limit buckets are disposable: a row lost re-opens one
-- budget once. Unlogged, a spend waits for no write-ahead log flush. The
-- table is rewritten under its exclusive lock until this migration commits;
-- a spend that waits past its deadline meanwhile is admitted on the
-- process's own budget.
ALTER TABLE IF EXISTS ops.rate_limit_buckets SET UNLOGGED;
