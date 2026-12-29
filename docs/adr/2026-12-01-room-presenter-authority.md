# Room presenter authority and metadata recovery

Status: accepted

## Decision

Comms stores presenter authority in PostgreSQL, scoped to the LiveKit room name
and SID. Presenter order and identity spelling are retained; a demotion ends a
wallet's role in every spelling. Existing scene ban and
admin relations remain authoritative for scene policy. Logical World lobby
moderation records the authorized per-address operation described below. Room metadata is a
projection of those facts, with unrelated fields preserved from a successful
LiveKit observation.

`gatekeeper::room_metadata` owns the normalized presenter rows and per-room
projection progress. Manual edits commit their desired change before the bounded
synchronous projection attempt. A failed attempt returns an error and leaves
repair work durable. Repeating the edit is safe. SQL and provider failures do not
supply an empty authority set.

Each LiveKit-configured serve runs one local `comms-room-recovery` dispatcher
independently of fleet job leases. The metadata operation runs five seconds
after its prior pass. The inventory operation runs sixty seconds after its own
pass. Both retain their own schedules, retries, and per-operation metrics.
Use `spawn_local_group` for related per-replica operations. Its configuration
closure completes registration before launch. A forced shutdown reports
the single parent task. Claims expire if the process stops during repair.
Inventory starts with up to fifteen seconds of jitter to spread replica startup.
Due repairs can run four projections concurrently. Inventory takes at most
two slots, preserving room for failed presenter and ban updates even during
a slow inventory pass. Both draw on six shared background
room permits per serve. The listing releases its permit before dispatching rooms.
Permits cover local futures including SQL work, excluding interactive requests
and provider work that survives a client timeout. A successful complete absence may
park only unchanged captured schedules, preserving the incarnation, grants and
initialization. Explicit edits and inventory rediscovery wake them again;
absence never becomes authority to delete or reseed facts. Errors remain retryable.
Due work and rotating room inventory checks include apparently successful projections:
a delayed older provider request can overwrite an acknowledged newer request.
The worker claims a room in a short SQL transaction, releases that transaction
before provider I/O, and checkpoints only its own claim and observed incarnation.
The complete owned projection includes presenters and the applicable current
scene admins and bans. Retired scene rooms retain their existing bans-only policy
for moderation fields. Presenter-only rooms remain recoverable.

Automatic webhook initialization excludes voice rooms and unregistered World lobbies. Scene
and preview rooms with established presenter authority still need the causal
successor check. If current moderation resolves successfully to no owned fields
and SQL has no presenter scope, projection abstains before provider inventory;
unknown moderation or SQL remains an error. Existing presenter-only scopes still
receive complete presenter repair.

Before an initial projection exists, a signed `room_finished` recorded for the
exact room and SID ends the corresponding start hint's initialization work.
The start retains this evidence when the room name is reused and the lifecycle
row tracks a different SID. The evidence expires with the start, so compaction
of the finish cannot interrupt recovery. A delayed start can use a finish
still retained at admission. This leaves any established projection and its
repair obligations intact.

An authenticated `room_started` hint with an explicit SID different from a known
SQL projection completes its metadata effect as not applicable. This hint has no
participant proof to establish a successor, and different opaque SIDs do not
establish age. The check performs no provider request, changes no authority and
installs no success cooldown. Matching-SID provider failures and unknown SQL
remain pending. Participant effects retain their independent proof requirement.
Completed hints leave the ordinary retained deduplication window and can release
their event and payload budget through compaction.

LiveKit updates room metadata by name without an expected SID or revision. SID
checks around the request and cooperative SQL claims cannot fence a request
already executing at the provider. Recurring readback restores the current
projection after conflicting old requests settle; it does not promise an
observer will never see stale metadata. Unrelated third-party writers need an
explicit field-ownership agreement.

## Logical World lobby moderation

An authorized scene operation updates its scene and its World lobby. The lobby
keeps the last accepted operation for each address and field: adding an address
in scenes A and B, then removing it in A, removes it from the lobby while B's
canonical membership remains. A union of scene membership or a default-scene
selection cannot represent this contract.

Comms stores this desired effect in `social.world_lobby_metadata` and
`social.world_lobby_members`. The header records initialization and removal
cutoff independently of physical SID. Canonical scene mutations, lobby facts
and repair revisions commit together under the common room lock, even on a
replica without configured media. Repeated accepted ban/unban operations retain
their effect; rejected requests do not register a scope. The facts supply only
metadata projection, never admission or administrative authority.

A registered lobby imports both existing arrays once after a successful provider
observation and current-SID check. Explicit positive and negative operations
win over delayed seeds. Missing or malformed provider state remains unknown.
After initialization, removing a membership deletes its row; the permanent
header prevents another seed. World removal seals the header without provider
I/O, removes seeds and explicit facts at or before its monotonic cutoff, and
preserves later operations. Re-add and room recreation cannot reimport old
arrays. A proved physical successor retains logical moderation but discards
predecessor presenter grants under the existing successor proof.

The current metadata worker includes logical headers without physical rooms in
its bounded due scan. Claims, complete projection and conditional acknowledgement
remain in the existing projector. Coordinated writer drain is required before
first bootstrap. Unknown historical entries cannot be reconstructed after they
were already lost; pre-bootstrap negative obligations remain live work until a
successful seed or removal seal. Current memberships and unfinished explicit
addresses determine retained rows; retries create no operation history.

## Grant lifetime and webhook ordering

On first adoption of an existing room, Comms initializes SQL presenter facts from
that room's observed metadata. Adoption is serialized and conditional on the SQL
incarnation observed before the provider lookup. Grants survive a serve restart
within the same LiveKit room SID. Stored room inventory cannot replace that SID
or erase its grants, including when ListRooms omits the room. Such observations
leave projection pending.

A successor needs an authenticated webhook room SID and a fresh read of that
identity's exact ACTIVE participant SID from the configured live reader. Before
this read Comms captures the current projection SID and revision; afterward it
rechecks both and the webhook session under the shared room lock. Only then does
it discard predecessor grants and establish the successor without presenters.
An initial webhook receipt alone is insufficient: existing presenter authority
can predate the webhook authority tables. This check runs before webhook metadata
initialization. It does not require retaining every historical participant or
room SID.

Explicit operations that already create rooms have another positive live source:
an unconditional `CreateRoom` response from the RTC room owner, verified in the
self-hosted LiveKit 1.13.10 implementation. Before this call,
Comms captures the projection's SID and revision and the webhook room lifecycle
state; afterward it compares both under the common room lock. It validates the
returned room name and SID. A different SID starts without predecessor presenter
grants or imported presenter metadata, preserves logical lobby moderation and
invalidates prior projection claims. Same-SID authority survives. No SQL
transaction spans the provider call. Passive inventory never creates a missing
room to obtain this evidence, and an authenticated `room_finished` alone does not
prove the provider deleted its room. This path supports an empty recreated room
without waiting for a participant join or requiring a participant-reader flag.
It does not establish broader managed-provider deployment readiness.

Manual edits remember the admitted participant session and event under the same
SQL room lock used by webhook admission. Demotion also retains a positively
observed current provider participant SID, including a JOINED participant that
has not become ACTIVE yet. That SID is a suppression fact only; successor proof
still requires ACTIVE. The subsequent SQL edit must still
match its captured incarnation. This covers a participant whose join webhook has
not yet arrived; the observation is not atomic with autonomous later provider
joins. An unfinished original join cannot undo
a later demotion. A different physical participant SID may regain an eligible
grant. Admin promotion initiated by token admission captures the identity's edit
revision before its deferred authority lookup; a later manual edit wins. The
optional inline capture has a 250 ms budget and skips promotion on uncertainty;
the background lookup retains its independent five-second budget. Failed or
unprivileged lookups create no presenter grant.

Removing a scene admin ends their presenter role in the scene's current room. The
grant and the role end in one transaction under the room lock, and the raised
edit revision refuses an admission that read the grant before it ended. The role
stays for a wallet that manages the scene without the grant, and for one whose
role was last given by hand by another wallet that still manages the scene. Each
role records that last wallet, for each spelling it was given in; one without a
recorded granter ends with the grant. An authority that cannot be read, a lease
document included, refuses the removal. The authorities are read before the room
lock. Under it only roles without a granter and those of the granters found not to
manage the scene end, so one that a manager gives while the removal waits stays.

A manual edit signed under a scene admin's grant reads that grant again under the
room lock and is refused when it ended meanwhile. An edit that waited for the
room therefore cannot undo the removal. LAND, lease and World authority are not
read again there: no provider or index call runs under the lock.

A legacy webhook without room SID does not acquire incarnation authority from
whichever room happens to exist now. It may reuse an already established exact
participant/incarnation binding. A legacy leave can remove only a fact bound to
that session; an unknown join binding remains retryable. An obsolete shared
session or missing exact leave grant supersedes the matching effect attempt.
Provider uncertainty retains work. Neither an empty SID nor a stored room
observation establishes a new binding.

Streamer pruning retains connected streamers. Idle expired tokens are removed
first, followed by the oldest idle entries when needed for the existing nominal
32-entry limit. This limit never evicts a connected streamer merely to fit.

Credential cleanup prunes known SQL grants under the room lock independently of
stored room inventory and physical eviction. It targets the revoked credential's
ID and legacy untagged publishers; a replacement created while cleanup is in
flight keeps its own grants. SQL revocation commits with durable projection work
before the best-effort provider update. A delayed old update cannot restore SQL
authority, and the normal recovery worker repairs its metadata.

Every SQL presenter addition checks a publisher's active, unexpired credential
and exact room binding within the addition transaction, including first adoption,
manual promotion, token minting and webhook recovery. The transaction takes the
room lock and then credential row share locks in UUID order, keeping them through
the grant write. Deactivation commits before its cleanup takes the room lock.
A delayed join cannot restore a grant after deactivation even if its webhook
session remains current; that effect is superseded. Invalid legacy seeds are
omitted, while an invalid new promotion or token grant is refused.

Physical eviction and SQL revocation both run even if the other fails. Either
safety failure retains the credential cleanup receipt. An unconfigured worker
still prunes known SQL grants but retains physical cleanup without calling the
provider. When no presenter scope has ever been adopted, missing room inventory
leaves legacy presenter cleanup pending; it cannot establish an empty authority
set. Only derived projection failure can outlive a completed safety cleanup.

## Cast commands

The private cast-bot `ready` message includes the SID of the room it actually
joined. Serve binds the session to that SID. Each recognizable presentation
command checks current SQL presenter membership through the existing `Rooms`
interface, with a three-second outer deadline and without holding the session
mutex during I/O. Unknown authority refuses the command. The bot's metadata
filter remains an early traffic filter, so projection lag can delay a new grant
but cannot authorize a demoted presenter in serve. A command authorized before a
later demotion may finish.

## Deployment and validation

Live participant reads require the same endpoint declaration as webhook
replacement admission: `LIVEKIT_LIVE_PARTICIPANTS_API_URL` must match the configured
API endpoint, whose operator has verified the live PSRPC reader. Missing or
mismatched capability returns retryable unavailable for demotion observations
and successor establishment. Ordinary same-incarnation projection does not need
that roster. The declaration does not remotely attest the server setting; see
the [webhook authority decision](2026-12-01-durable-livekit-webhooks.md).

Drain incompatible metadata writers before activating the SQL authority path.
Initial adoption cannot recover presenter entries already lost before the
upgrade. Upgrade serve and cast-bot together: a bot omitting its room SID cannot
establish command authority. No new service, pool, public route or client packet
is introduced.

SQL races, restart recovery, room recreation, legacy webhook evidence, delayed
provider writes and stale-metadata command tests are required acceptance checks.
Fake provider tests establish application behavior, not a live SFU result.
Production propagation latency and complete-pass age depend on room population,
provider latency and serving replica count; a wake interval is not an enforcement
deadline.
