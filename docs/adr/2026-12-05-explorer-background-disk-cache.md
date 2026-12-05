# Explorer publishes native asset cache entries in the background

Accepted on 2026-12-05.

## Context

Explorer can hand a verified download to an asset loader as soon as the bytes are
available. Writing and synchronizing an optional disk cache copy can take longer
than the loader needs to wait.

## Decision

Native Explorer delivers verified asset bytes while a bounded background writer
populates the disk cache. The writer limits concurrent I/O, pending jobs, and the
total bytes retained by those jobs. In-process readers can use pending bytes.
If the writer reaches its limits or the process exits early, a later load can
fetch the asset again.

The writer synchronizes each staging file with `sync_all` before atomically
publishing it. Publication and eviction serialize per cache key, including across
cancelled eviction futures. An eviction invalidates pending writes for that key,
and a superseded write cannot replace a newer published file.

All native cache publishers—both background writers and direct `cache_bytes`
callers—stage, write, and synchronize with `sync_all` outside the trim lock,
then acquire a shared trim read lock only across the final closed/generation
check and atomic rename. Cache trimming closes publication, invalidates pending
writes, and acquires the exclusive trim write lock before scanning and pruning
the cache directory. Because the trim lock is never held during file writes or
`sync_all`, application exit does not block on stalled disk I/O; any writer
reaching the commit step after trim observes the closed gate, skips renaming,
and removes its staging file.

Web Explorer uses its existing browser cache path.
