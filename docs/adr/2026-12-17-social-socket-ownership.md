# Verify the last Social socket before cancelling a call

An authenticated stream and an RPC transport can belong to the same wallet
on different servers. Local topology is insufficient to prove a disconnect.
Voice-capable servers register each socket in PostgreSQL before admitting it.
The server renews only its own live set and sleeps when there are no tokens.
The database is the serialization point for registrations, normal release and
new calls. After consuming a valid token, only a release that sees no peers
can remove a pending call. Lock the call row, then read participants with a
fresh snapshot to account for a concurrent acceptance.

A stale token may delay immediate cancellation. Its expiry alone never
authorizes ending a call. The existing unanswered-call deadline bounds
the fallback. A partitioned server closes sockets after 110 seconds
without confirmation for that socket. Coordinate the transition from older builds that do not register
tokens. The release transaction uses the database clock.

Subscribers are counted per process on wallet and receiver transitions.
The exporter takes a weak reference and samples both counters at scrape
time. Neither socket ownership nor local metrics can use one fleet leader.
