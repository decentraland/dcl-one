# Shop transaction inclusion and publication

Accepted on 2026-12-30.

## Context

A wallet can see a mined transaction before Shop can serve its effects.
A transaction can also go through a relay, have several recipients or
move to another block. A transaction sender or an advancing cursor alone
cannot tell the caller when to read a listing or an inventory again.

## Decision

Shop distinguishes inclusion in the canonical block observed during the
check from publication by the readers. The caller supplies only the chain
and transaction hash. A signed Shop session binds that request to the
mounted path and exact body. Clients without a session keep their normal
refresh path. This check needs no interactive wallet prompt.

Concurrent callers can share the receipt and block lookup. Each caller
gets a separate assessment of the events involving their address, on a
fresh database snapshot. A matching log from an unknown asset or another
network cannot establish participation. The answer applies only to
supported events, never to the success of an entire cart.

The status follows the receipt in its observed block, even when a reverted
transaction carries fee logs. MANA transfers, burns and execution markers
alone establish no participation. This check covers purchases, transfers
to another holder and listing changes. A client seeing an unsupported
operation keeps refreshing normally. HTTP 422 ends checks for that
transaction when its receipt exceeds a limit. HTTP 503 permits a retry.

## Consequences

The response is private and cannot be cached. A change of block requires
a fresh check. An unavailable source or missing event leaves publication
unconfirmed. The answer is a cue to refresh. It cannot grant permissions,
prove current ownership, authorize settlement, change confirmations or
write into an index.

## Timing of Polygon publication

The local relay can [advance the next Polygon walks](../../DATABASE.md#earlier-polygon-walks-after-a-local-relay-submission)
after recording a verified paid call. It supplies no hash, wallet,
target height or claim of inclusion to the indexers. Each walk verifies
finalized history independently. Clients need no additional request.
The public transaction check remains read-only.

Only the Polygon NFT, trade events and sales indexes can start an
early walk. They keep the ordinary companions at the same checkpoint.
A separate walk can cost additional RPC reads each cycle until the
checkpoints match again. Skip an early opportunity that could leave
a running local peer or a peer at the same or unknown position behind.

The lease holder groups messages with a local timer. A second attempt
covers transactions still pending on the first pass. This trades an
occasional redundant walk on a lease change for simpler coordination
without shared scheduling state. Every missed message is recoverable
through normal indexing.
