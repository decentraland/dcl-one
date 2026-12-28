# Pulse generation fencing and complete selection discovery

Status: accepted

Each deployment audience has one current Pulse generation. The root process owns
its PostgreSQL session lease and writes a fresh UUID and increasing sequence epoch
to `social.pulse_authority_generation` on that same session before starting Pulse.
The UUID remains the opaque source incarnation on existing messages. Pulse receives
an interface containing the committed binding and local loss cancellation; it imports
no Gatekeeper code and persists no assignments or takeover ledger.

Gatekeeper checks the current binding through its existing database pool. Generation
row share locks precede wallet safety and realm locks and remain held through local
SQL mutation or credential authorization. A successor's row commit linearizes the
cutover. The binding is durable until then, with no periodic renewal write competing
with those share locks. Unknown source UUIDs cannot allocate selected-state capacity.

Mint and final socket delivery are separate operations. Each obtains a fresh,
exact-stamp, single-use permission with an original two-second deadline including
pool checkout. A stale source cannot obtain another permission after cutover.
Pre-cutover permissions may complete within their original deadline. Already issued
credentials, cleanup quarantine and accepted transport bytes retain their existing
finite validity; local lease-loss detection is not instantaneous physical revocation.

Pulse serves one immutable bounded selection view on source-specific NATS subjects.
Readers share its UUID, digest and ordered pages during its lifetime. Only a complete
view with a final current-generation check can seed reconstruction or support known
older-generation retirement. Entries are hints; fresh per-target selection and SQL
checks still decide admission. Subscriber discovery is a cooperative future in its
existing job, retaining one bounded vector and rotating through all its targets.

Obsolete selected slots require a known lower epoch, complete newer view, elapsed
pre-cutover permission window, exact uncertain-SQL settlement and no outstanding slot
handles. Foreign realm rows and independent cleanup/takeover obligations are retained.
UUID inequality alone cannot retire unidentified historical state. Current-view
wallets retain their exact old slots until reseeding, preserving a changed-session
takeover predecessor; absent old wallets can still free bounded capacity.

Pulse waits for its database and its lease at startup instead of exiting, so a
restart supervisor's back-off cannot keep it down after the database returns. It
checks its settings before it waits, and it opens no port, `/metrics` included, until
its generation is committed. A holder that loses the lease still exits: its epoch is
spent, and only a new process takes the next one.

The schema is applied before Pulse startup. Incompatible Pulse and Gatekeeper writers
must be upgraded together with admissions stopped. Database restoration requires the
same stopped-writer boundary and a fresh acquisition before reopening admissions;
a restored row grants no permission to reuse an old capability. Public client packet
shapes and credential validity budgets remain unchanged.

The encoding and queue limits are safety bounds. Renewal throughput, process memory
and recovery duration require measured runtime evidence.

The internal room-authority HTTP request includes `X-Pulse-Authority-Source` as a
canonical UUID. Its HMAC preimage is method, exact path, timestamp, nonce, source
UUID and body hash separated by newlines. Gatekeeper checks the current source
before policy evaluation and again under a generation share lock at lease issuance
or renewal. Missing headers and unregistered sources fail closed. This internal
contract requires coordinated client/server upgrade; protobuf and native packets
are unchanged. The HTTP client takes an immutable root capability and refuses late
responses or cached admission after local loss. Its production activation is not
provided by this change; the mounted authority endpoint enforces the binding.

## Amendment on 2026-12-22

A Pulse keeps its unfinished takeovers in memory, so the Pulse that replaces it never asks for
them. Their stored receipts then kept those wallets out of nearby chat and voice for good.

The connector's island subscriber now finishes them from the receipt. It does so only when the
audience has a registered generation and no registration names the receipt's source. Every Pulse
commits a fresh UUID before it starts and none is reused, so that source cannot return. Every
attempt starts with that check, under the generation share lock. The transaction that records a
final removal does not repeat it, because a replaced source stays replaced.

Nothing is discarded on that evidence. The predecessor is still removed from its own room. With a
self-hosted LiveKit the full token quarantine always applies to a removal the replaced Pulse
left unconfirmed, because a receipt does not name its successor's room. One already confirmed is
retired without it. Only a confirmed receipt is retired. A removal with an unknown outcome is
repeated only as the next amendment allows.

## Second amendment on 2026-12-22: repeat an unknown removal of a replaced Pulse

Status: accepted. It reverses "an unknown outcome is never repeated" for one case.

The rule exists because an unknown removal can still arrive. LiveKit names a participant only by
room and wallet, so a late removal could evict the wallet's new session from that same room. That
needs a new credential for the room, and a replaced Pulse's room never gets one:

- Each Pulse process puts a fresh UUID in its cluster IDs, so a later Pulse never names that room.
- Every island credential needs the registered Pulse's grant for its own cluster.

A late removal can then only repeat what the new one does. So once the receipt's Pulse is replaced
and its removal is 30 seconds old, which is past its request timeout, the connector records the
attempt as `superseded` and sends another. The new attempt has a higher cutoff and needs its own
positive answer. The unknown attempt never raises the token floor.

A repeated first removal waits the usual quarantine and is followed by a final one. A repeated
final removal does not wait again: the quarantine ended before the first final removal was sent,
and no credential for that room can have been issued since.

Two cases stay closed. An unknown removal of the current Pulse can still meet a new session in the
same room; it is freed when that Pulse is replaced. A ban removal does not record which Pulse named
its room, so nothing proves that the room is retired.
