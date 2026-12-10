# Pulse is the online authority

- Status: Proposed
- Date: 2026-12-10
- Amends: [Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md), for the carrier of the population: the same statistics stream now carries native members.
- Supersedes: [Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md), for its heartbeat population and the observation and producer feeds that fill it.
- Amends: [World presence counts as online](2026-11-21-world-presence-counts-as-online.md), for the World LiveKit leg of social presence.
- Relates to: [Reserve World capacity when issuing player tokens](2026-12-03-world-player-capacity.md), which stays as it is.

## Context

Several sources answer who is online and how many today, each on its own clock and
with its own rule for which identity counts:

- the periodic presence snapshot, which gives places their `user_count`;
- LiveKit room rosters, which give `connected_addresses`, `/live-data` and the
  World half of social presence;
- the heartbeat population of the Archipelago statistics, which gives
  `/comms/peers`, `/hot-scenes`, the map's People layer and the Sites live rails;
- the discovery beacon of native Pulse sessions, which gives `usersCount` in
  `/about` and `/realms`;
- Pulse islands, which give Genesis social presence.

Two surfaces on one page can therefore disagree about the same player. A player
standing in a scene can appear in `/comms/peers` while the place's `user_count` is
0 and its roster is empty, because the place reads a snapshot taken minutes
earlier and a roster that is empty until the client joins that scene's room. A
count that could not be read is shown as 0, which looks the same as an empty place.

Pulse already authenticates every native client, knows its realm and position every
second, and already publishes a statistics stream that every `serve` process reads.
The population in that stream, however, is the `/ws` heartbeat set, not Pulse's own
sessions.

## Decision

Pulse is the only source of online, presence and player-count information.

**The rule.** A wallet is online when it has a live native Pulse session (ENet or
WebTransport). The identity is the lower-cased wallet, and a wallet is one member
however many sessions it holds; Pulse already evicts the older session. Scene
listeners, the authoritative host, Cast streamers and watchers, voice-only
participants and bot identities never count. Where a member is means the realm
string its session stated and the parcel of its last accepted position.

**The carrier.** The statistics stream of
[Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md)
carries the population. Subject `archipelago.statistics.snapshots.v1`, its
framing, revisions, recovery and writer fencing stay.

- Its snapshot gains a table of members (wallet, realm, position, parcel and time of
  the last update) and the time Pulse took it.
- Each one-second pass publishes at most one coalesced members change: joins, leaves,
  realm changes and parcel changes. Movement inside a parcel is not a change.
- The checkpoint every five seconds carries every member with its current position
  and closes any gap. A position read from a member can therefore be up to five
  seconds old.
- Pulse publishes the population whenever a broker is configured, whether or not
  clustering is enabled.

**What retires.** `/ws` heartbeats no longer count for anything. The `/ws` socket,
its heartbeats and island assignment stay as they are for clients that use them,
and `engine.islands` and `engine.discovery` stay for that connector. The heartbeat
population in the statistics snapshot and its changes, and the
`archipelago.statistics.observations.v2` and `archipelago.statistics.producer.v2`
feeds, are deleted.

**One view, honest states.** Every `serve` process turns its statistics reader into
one in-process view of the population, and every surface answers from that view and
from nothing else. The view is `Fresh` while updates keep arriving, `Stale` while a
gap is open or the last update is recent but not current, and `Unavailable` once
nothing has arrived for long enough. A stale view serves its last state; an
unavailable view answers `null` (for example `connected_addresses: null`), never an
invented zero. Freshness is judged by the local receipt time of the last update, so
clock skew between processes does not matter.

**Public shapes stay.** HTTP shapes, the `/ws` protocol and the Pulse client
protocol are unchanged, and the pinned Archipelago statistics shapes stay byte for
byte. What changes is what the numbers mean: the legacy statistics routes list
native Pulse members instead of heartbeat peers, with lower-cased ids and positions
up to five seconds old, and a place's count is the number of distinct wallets on its
parcels now.

**The named exception.** World admission and capacity stay on LiveKit occupancy
plus the unexpired grants in PostgreSQL, as in
[Reserve World capacity when issuing player tokens](2026-12-03-world-player-capacity.md).
Pulse cannot see Cast participants or grants that have not been redeemed, and the
realm and position it holds are claimed by the client, so a limit keyed on them
could be forged. That ADR is unchanged apart from one sentence: capacity is
resource accounting, not online status.

**Documented limits.**

- Counts cover this deployment only. Counting across several instances is later
  work.
- A World member whose position lies outside Pulse's parcel grid counts in the
  World total and on no parcel. Entering a World outside the grid is not expected to
  be possible.

**Landing.** The standing rule is that an internal contract changes atomically with
all its users. This change is a named, time-boxed exception, for this series only:
new fields and the new change type land first; readers move one pull request at a
time; an old field, change type or subject keeps its old meaning until it is
deleted, and is deleted in the same change as its last reader; and no answer reads
two sources. Client-facing contracts stay compatible throughout.

## Relation to earlier decisions

- [Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md) is
  extended for its carrier and superseded for its population: native connections
  now are the peers, a peer leaves when its session ends, and the heartbeat
  population and its feeds are removed. Pulse's ownership of the population, the
  read-only view in `serve`, content enrichment and the compatibility pins stay.
- [World presence counts as online](2026-11-21-world-presence-counts-as-online.md):
  its World LiveKit leg retires once social reads the view, so a wallet in a World
  is online because it is in the view. `comms.room_events.v1` stays for its other
  consumers.
- [Reserve World capacity when issuing player tokens](2026-12-03-world-player-capacity.md)
  is unchanged, as above.

## Consequences

- One writer, one identity and one observation answer every online question, so
  two surfaces no longer disagree on the same clock.
- Pulse is a single process per deployment. When it is down the counts age to
  `Stale` and then `null` instead of silently reading 0; a restart repopulates the
  view as clients reconnect, and the count is low, not frozen, until then.
- A client that is not on Pulse is not online. Every supported client uses Pulse.
- Realm and position are claimed by the client, as heartbeats were. One wallet is
  one member, so inflating a count takes many wallets, and admission is not keyed
  on them.
- A native session whose transport dies without a disconnect stays a member until
  Pulse removes it; if that is found to occur, native members get an idle expiry.
- LiveKit rosters (`/scene-participants`, scene-room routes) remain facts about
  media rooms, not online status.
- The presence archive becomes a sampler of the view; its routes and shapes stay.
- The size and rate of the checkpoint and change traffic are to be measured before
  the readers move; this ADR sets no figure.

## Alternatives considered

- **A new full-frame subject for the population.** Simple to reason about, since a
  lost frame costs one pass, but it adds a second stream, second recovery and
  second fence beside one that already exists and already carries islands and
  discovery. Extending the stream reuses its revisions, checkpoints and recovery.
- **Keep LiveKit for Worlds.** It would leave a second online authority with its
  own identity rule and clock, and social presence split across two systems. Only
  admission, where LiveKit sees what Pulse cannot, keeps it.
- **Count `/ws` heartbeats as a second input.** It would keep a population that
  Pulse cannot verify and that has no expiry, for a client class that does not
  exist among supported clients.
