# Verify the last Social socket before cancelling a call

An authenticated stream and an RPC transport can belong to the same wallet
on different servers. Local topology is insufficient to prove a disconnect.
Voice-capable servers register each socket in PostgreSQL before admitting it.
Each process creates a random generation on first admission. The RPC server
renews one row every 30 seconds while it has sockets. It sleeps after the
last token and any abandoned registrations are gone. This keeps renewal
writes proportional to active replicas. Admission writes a token and its owner mapping and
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
allows ten seconds for timer delay and clock-rate drift. A lost or expired row
cannot be renewed. Recovery requires a new random generation. Admission and
release use shared transaction advisory locks to serialize against renewal
and expiry verification. Cleanup releases its exclusive locks before
scanning and deleting tokens. A waiting renewal takes precedence over later
admissions.
Releases for locally fenced tokens skip the database entirely.

The release transaction uses the database clock. A release has two seconds
to acquire a connection and prepare the changes. Once commit starts, the
server allows five more seconds for acknowledgement. On timeout it
discards the connection to free the pool slot and queues token cleanup.
A confirmed commit still triggers ENDED. A lost acknowledgement or a process
crash before publication can still prevent delivery.

If cancellation or a deadline interrupts registration, renewal or release
with a checked-out connection, the task discards that connection. This
frees the pool slot without waiting for a ping on an unresponsive transport.
Pool acquisition can time out before the handler receives a connection.
Completed queries retain normal pooling, including PostgreSQL error replies.
A subsequent pool health check uses the shared transport settings. A network
failure during that check can still delay returning the connection.

For generation creation, admission, renewal and release, PostgreSQL limits each lock wait to
500 milliseconds, each statement to 1.5 seconds and transaction idle time
to two seconds. Stricter settings still apply. A blocked call must release
the shared generation lock promptly so other wallets can renew. A failed or ambiguous release leaves
the token queued for cleanup and never triggers a second cancellation attempt.

A failed admission before commit simply rolls back. After commit begins,
an abandoned token stays queued until the heartbeat confirms removal or
the generation retires. Each renewal deletes at most 1,024 abandoned tokens.
At that backlog, maintenance wakes immediately and drains successive
batches through the final partial batch. Failed attempts retain the normal
three-second backoff. New admissions receive 1013 only while the queue
remains at or above the threshold. Only existing reservations can grow the queue further.
Cleanup never cancels calls. Legacy token owners remain
visible through their individual deadlines. See the [migration and rollback
steps](../../DATABASE.md#rolling-upgrade-from-independent-socket-deadlines).

Subscribers are counted per process on wallet and receiver transitions.
The exporter takes a weak reference and samples both counters at scrape
time. Neither socket ownership nor local metrics can use one fleet leader.
