# Verify the last Social socket before cancelling a call

An authenticated stream and an RPC transport can belong to the same wallet
on different servers. Local topology is insufficient to prove a disconnect.
Voice-capable servers register each socket in PostgreSQL before admitting it.
Each process creates a random generation on first admission. The RPC server
renews one row every 30 seconds while it has sockets. It sleeps after the
last token and any abandoned registrations are gone. This keeps renewal
writes proportional to active replicas. Admission still writes one token and
requires a live generation within five seconds. Shutdown blocks new admission
before ending sockets. Normal releases can finish during the drain.
The database is the serialization point for registrations, normal release and
new calls. After consuming a valid token, only a release that sees no peers
can remove a pending call. Lock the call row, then read participants with a
fresh snapshot to account for a concurrent acceptance.

A stale token may delay immediate cancellation. Its expiry alone never
authorizes ending a call. The existing unanswered-call deadline bounds
the fallback. A partitioned replica retries after three
seconds and closes the entire generation at 110 seconds from the start of
the last confirmed renewal. Database attempts have a five-second bound
and cannot extend that local deadline. The two-minute database deadline
allows ten seconds for timer delay and clock skew. A lost or expired row
cannot be renewed. Recovery requires a new random generation. Admission and
release use shared owner locks to serialize against renewal and cleanup.
The release transaction uses the database clock.

A failed admission before commit simply rolls back. After commit begins,
an abandoned token stays queued until the heartbeat confirms removal or
the generation retires. Each renewal deletes at most 1,024 abandoned tokens.
At that backlog, new admissions receive 1013 until the queue falls below
the threshold. Only existing reservations can grow the queue further.
Cleanup never cancels calls. Legacy token owners remain
visible through their individual deadlines. See the [migration and rollback
steps](../../DATABASE.md#rolling-upgrade-from-independent-socket-deadlines).

Subscribers are counted per process on wallet and receiver transitions.
The exporter takes a weak reference and samples both counters at scrape
time. Neither socket ownership nor local metrics can use one fleet leader.
