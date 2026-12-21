# Share Gatekeeper scheduling and retain independent ownership

A fleet worker used seven periodic registrations for streams, place removal,
access rechecks and expired media. A single serial pass could let slow owner
resolution delay ingress cleanup. One parent lease would also let a cleanup
standby take authority over unrelated work.

Use the existing dispatcher with a separate media group. Retain each name,
eligibility, retry delay, progress, cancellation signal and lease. Start
one local task only where an operation is eligible. Show the operations as
handlers in fleet administration. Keep the key listener and ban removal
independent. A provider outage must leave other ready futures runnable.

## Rollout

Migrate the additive cleanup table before deploying the new worker. Keep
one lease namespace across versions. With leases disabled, restrict shared
work to one eligible writer. Verify a cleanup standby takes only its allowed
operations and that the oldest due cleanup age recovers after a provider
outage. A rollback leaves queued work until an upgraded owner returns.

## Voice room generations

LiveKit deletes by name. The deadline on the HTTP request cannot stop a
remote request that has already arrived. Reusing a community or caller-supplied
private ID for a new conversation could let that delayed request evict its
participants. Separate the logical ID sent over HTTP and social RPC from
the physical name in a LiveKit grant. Consumers of those grants must use
the supplied room. The name is visible to clients and operators.

With the switch enabled, append a colon and a fresh UUID to the original
room name. Keep that UUID for the lifetime of the private call or until the
last community participant row disappears. The first participant chooses
a generation under the admission lock. Concurrent joins, speaker actions,
kicks and endings use the stored value. The credential writer mints locally
before commit. A mint failure rolls back the admission. Existing legacy rooms
keep their names through the transition.

Community join webhooks compare the generation in the membership update.
The matching participant is the only row locked for presence. If it is absent,
check whether another member still occupies the generation before scheduling
cleanup. Departures can end the whole conversation and lock the roster.
A delayed event for another generation cannot update presence.
A stale generated join or leave queues deletion of the old physical room,
except when LiveKit already confirms room deletion. This covers an old grant
recreating a retired room. Revision tracking in `social.livekit_webhook_rooms`
grows with the number of observed physical rooms. Monitor its size and keep
those keys while deferred effects rely on them.
Deferred effects retain the physical room, session and membership versions.
Expiry and explicit end save the original scope and generation in the deletion
intent. Explicit community end takes the admission lock before reading the
roster. Empty ends do nothing. A legacy community end keeps the admission
lock through its first bounded delete and commits a retry on failure.
Generated rooms try deletion immediately after commit. The dispatcher
retries after a minute if that attempt fails or the process exits.
Generated cleanup holds no PostgreSQL connection while awaiting LiveKit.
A failed or interrupted delete remains due and a successful delete acknowledges
only its own revision. Each serving process shares four voice
delete permits among expiry, explicit ends and webhook deletes. These
are independent of metadata inventory and repair capacity.

The dispatcher reserves capacity before claiming work. Pending webhook
deletes wait up to five seconds for a permit without a database checkout.
If all permits remain busy, a 503 leaves the receipt available for retry.
Once a provider delete succeeds, retries of ranking or membership work
skip the permit. Interactive grants and empty ends need no permits.

Private and generated community ends try to reserve a slot after commit.
If all slots are busy, the replica logs a warning and tries to make the
saved revision due immediately for the next dispatcher pass. Unconfigured
replicas can also end generated private calls. Community callers require
LiveKit configuration. A newer claim keeps its own deadline. The 250 ms
client budget includes pool checkout. A timeout during checkout leaves
the original one-minute retry intact. Once sent, the update may still
advance the deadline after the client stops waiting. Either way, the
cleanup request is durable.

A nonempty legacy community end needs the admission lock through its
first delete. On a configured replica with no free slot it rolls back
immediately and returns 503,
preserving the roster for retry. A transparent second attempt after
releasing the lock could retire a new roster under the same name.
No transaction waits for a permit.

A webhook retires a generated room when it records the first authorized
delete attempt, before contacting LiveKit. Retries target the same physical
room. If an old token recreates it, webhook intake queues cleanup and
tries the delete immediately with any free slot. The dispatcher covers
saturation, failure and process exit. Legacy names remain vulnerable
to delayed provider responses until all old sessions drain.
No new scheduled job is needed.

### Deployment and rollback

1. Apply the additive schema before deploying. Leave
   `social.voice_room_generation_mode` empty. Confirm code that consumes
   grants treats the full room as opaque. Deploy every API replica, webhook
   receiver, worker and standby. Drain legacy versions including rollback
   pools and prevent their automatic restart. They construct unqualified
   room names and cannot consume generated cleanup intents. The database
   refuses legacy inserts into an existing generated community roster, but
   cannot correct the media grant or deletion target of an older binary.
   Confirm all enabled dispatchers and rollback images are generation-aware
   before switching on. A failing legacy admission warrants a fleet audit.
2. After that check, run
   `INSERT INTO social.voice_room_generation_mode(enabled) VALUES(true) ON CONFLICT DO NOTHING`.
   Verify a new room has a suffix, a second join uses the same room, and
   reconnecting after expiry uses a different room. Watch failed deletes,
   due queue age and pool waits. Existing unsuffixed rooms retain their
   admission lock during cleanup and can wait for the five-second RPC.
3. To stop creating new generations, remove the switch row with
   `DELETE FROM social.voice_room_generation_mode` on a quiet fleet.
   Existing generated rooms still work with this binary. Before a binary
   downgrade, quiesce admissions, drain generated sessions and their
   webhook effects and wait for generated cleanup to finish. Confirm no
   non-null `room_generation` remains in either voice table and no
   non-null `logical_scope` remains in the queue. Let previous grants and
   any outstanding legacy deletes expire before resuming name reuse.
   Where delivery remains uncertain, keep the generation-aware binary and
   switch enabled. A downgrade restores the risk of late legacy deletes.
