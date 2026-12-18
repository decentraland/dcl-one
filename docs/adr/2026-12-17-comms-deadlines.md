# Schedule communication work from pending state

The broker keeps periodic link probes even with no requests. Request expiry
follows the earliest pending deadline and admission reclaims closed callers.
Pulse retains takeover state across reconnects and arms retry only when
pending. Each Cast presentation owns its empty-room deadline alongside
its command loop. This keeps lifecycle work local to the link or session.
RPC acknowledgements can complete synchronously after releasing the listener
lock. Legacy control checks still need a per-owner deadline.

Observe legacy socket counts and assignment queries before changing
authorization freshness. Keep moderation recovery and Pulse flag reads
independent. An ordered raw flags input with duplicate detection cannot
be reconstructed from a parsed JSON snapshot with another audience.
