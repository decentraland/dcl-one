# Publish Camera photo contributions during upload

**Superseded in part.** Camera publication no longer includes a seasonal Credits receipt.

## Decision

Both upload routes commit the image, its community ranking contributions and
the photo event together after storing both blobs.
A successful upload can be deleted immediately without losing its contribution.
Private photos count too.
A publication failure rolls back the upload, freeing the image slot.
An aborted transaction due to lock contention, a statement timeout, deadlock
or serialization failure returns HTTP 503 with `Retry-After`. A lost response
after commit is still ambiguous.
The publication marker deduplicates work for one photo ID. A second upload
gets a new ID.

Deletion withholding for reused hashes is released in the same transaction.
Camera mutations serialize verdicts in PostgreSQL by locking hashes in sorted
key order. An upload waits for those locks before updating community counters.
Approving one photo keeps a hold on bytes that another rejected photo still
names. Each server refreshes its local projection from committed data.
Storage collection can reclaim unreferenced bytes after a rollback.

## Recovery for older uploads

The [notification dispatcher](2026-12-15-notification-wakes.md) runs
`camera-photo-ranking` under its original fleet lease. By default every minute the owner
looks for incomplete publications using the partial index, even after an
empty pass. A replica can therefore recover an upload committed by an older
writer after the replica started. Missing blobs need restoration before the
photo can be published. A pending photo deleted before recovery can still
lose its contribution.

Once every writer and supported rollback version publishes atomically and
the pending index is empty, operators can set
`CAMERA_REEL_LEGACY_RANKING_WRITERS=false` on every replica. A clean scan
from the beginning then delays the next check by one hour. The owner keeps
the lease. A later restore can still create pending photos, so permanently
stopping repair would risk losing their events.
A busy or incomplete pass keeps the ordinary cadence. Each process starts
with a fresh schedule. Before data recovery or rollback, restart every
contender with `CAMERA_REEL_LEGACY_RANKING_WRITERS=true`. A running owner
keeps its lease and startup settings during the hourly wait. Confirm the
new owner in the authenticated `GET /admin/api/jobs` report.

## Rollout and rollback

Before routing any uploads to the new version, stop routing writes to older
Camera replicas and drain their uploads, deletes, moderation requests and open
transactions. An older delete can withhold bytes just reused by a new upload
because it does not participate in the hash locks. Keep older replicas read-only
while the new version handles writes.

Enable the [Camera upload alert](../../infra/monitoring/README.md#camera-upload-failures)
before admitting traffic. Check both upload routes on a canary.
Pause the rollout on sustained failures and verify storage and ranking writes
before continuing. Watch the repair handler's last error
and progress for remaining work.

For rollback, drain the new writers first and restore a repair owner before
accepting uploads, deletes or moderation on older writers.
