# Publish Camera photo contributions during upload

## Decision

Both upload routes commit the image, its community ranking contributions,
the photo event and any trial receipt together after storing both blobs.
A successful upload can be deleted immediately without losing its contribution.
Private photos count too. Credits uses the event insert time so that waiting
for an upload slot or storing bytes across a season boundary cannot backdate
the receipt. A publication failure fails the request and leaves
the owner free to try again. A lost response after commit is still ambiguous.
The publication marker deduplicates work for one photo ID. A second upload
gets a new ID.

Deletion withholding for reused hashes is released in the same transaction.
Camera mutations serialize their verdicts on the affected hashes in PostgreSQL.
Approving one photo keeps a hold on bytes that another rejected photo still
names. Each server refreshes its local projection
from committed data. Storage collection can reclaim unreferenced bytes after
a rollback.

## Rollout and rollback

Before routing any uploads to the new version, stop routing writes to older
Camera replicas and drain their uploads, deletes, moderation requests and open
transactions. An older delete can withhold bytes just reused by a new upload
because it does not participate in the hash locks. Keep older replicas read-only
while the new version handles writes.

A clean startup skips the leased repair job. An older writer can commit pending
work after an earlier check, so check again after draining.

```sql
SELECT EXISTS (SELECT 1 FROM camera_reel.images WHERE NOT ranking_published);
```

If this returns true, ensure an eligible replica runs `camera-photo-ranking`.
Restart an eligible replica if needed. Restore missing blobs before expecting
the backlog to drain. After it clears, restart the remaining replicas to drop
the registration. A failed or timed out check keeps the repair job available.

For rollback, drain the new writers first and restore a repair owner before
accepting uploads, deletes or moderation on older writers.
Keep the [Credits scan](../../DATABASE.md#camera-reel-photo-events-workload)
enabled in mixed fleets. The existing schema and photo event format serve both
versions.
