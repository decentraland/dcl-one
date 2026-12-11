# Pulse is the online authority

- Status: Proposed
- Date: 2026-12-10
- Supersedes in part: [Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md), for its heartbeat population and the observation and producer feeds that fill it. The same statistics stream stays and now carries native members.
- Supersedes in part: [World presence counts as online](2026-11-21-world-presence-counts-as-online.md), for the topology union that decides social presence: its World LiveKit leg and its Genesis island leg.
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

Pulse already authenticates every native client and holds its realm and position.
It publishes a statistics stream that every `serve` process reads, and, only while
`PULSE_CLUSTERS_ENABLED` is on, a one-second cluster pass with island and discovery
data. The population in the statistics stream, however, is the `/ws` heartbeat set,
not Pulse's own sessions, and the place `user_count` of Genesis is itself a
five-minute sample of that heartbeat set rather than an independent observation.
The member table, the one-second pass that feeds it and its publication without
clustering are new behaviour introduced by this decision, not existing behaviour.

## Decision

Pulse is the only source of online, presence and player-count information.

**The rule.** A wallet is online when it has a live native Pulse session (ENet or
WebTransport) whose placement is admitted: a public realm, or a realm for which it
holds a valid avatar admission lease. A session that a World refused, or that is
still waiting for its first lease, is not a member, and a session that loses its
lease or is denied leaves the member table. The identity is the lower-cased wallet, and a wallet is one member
however many sessions it holds; Pulse already evicts the older session, also
between a scene listener and a player session of one wallet. Scene listeners and
the authoritative host do hold native sessions and can state a realm; they are
excluded by their markers (`PeerState.scene_listener` and the authoritative-server
address). Cast streamers and watchers, voice-only participants and bots never
connect to Pulse, so no filter is needed for them. Where a member is means the
realm that admission resolved for its session and the parcel of its last accepted
position.

**Which realm is which.** Admission decides, once, and Pulse stamps the result on
the member record it publishes, so no `serve` resolves a World again and a
catalogue outage on a reader cannot move World members out of World totals. The
mapping is the existing one (`SceneIdentity::avatar_world`, shared by admission
and counts): the realm string a session states is trimmed and lower-cased, and a
World with an override is matched by that string; this ADR adds no new suffix
stripping. An override that equals Genesis is read as Genesis. A legacy duplicate
override goes to the oldest World and a canonical World name beats any override, as
admission already decides; a member counts on the World admission gave it, and the
collision is logged. Pulse refuses a session that states no realm, so there is no
default to read. Genesis is this node's `REALM_NAME`, defaulting to `main` as the
gatekeeper does. Admission also treats `main`, the configured `REALM_NAME` and every
`lsd:*` realm as public: `main` and `REALM_NAME` are Genesis, and a member in any
other public realm (`lsd:*`) counts in the node total, on no place and no World.
Place counts
key on the pair (realm, parcel), so a member in a World realm never counts on a
Genesis place even when its parcel coordinates coincide, and a World place is the
members of that World's realm (a World scene place, the members on its parcels in
that realm). A session whose realm matches neither Genesis nor a known World, such as
another catalyst's realm, is refused by admission and is not a member.

**The carrier.** The statistics stream of
[Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md)
carries the population. Subject `archipelago.statistics.snapshots.v1`, its
framing, revisions, recovery and writer fencing stay.

- Its snapshot gains a table of members (wallet, realm, position, parcel and time of
  the last update) and the time Pulse took it.
- Each one-second pass, a new pass that runs whether or not clustering is on,
  publishes at most one coalesced members change: joins, leaves, realm changes and
  parcel changes. Movement inside a parcel is not a change.
- The checkpoint every five seconds carries every member with its current position
  and closes any gap. A position read from a member can therefore be up to five
  seconds old.
- Pulse publishes the population whenever a broker is configured, whether or not
  clustering is enabled. Today the statistics stream is fed by the cluster feed and
  exists only with clustering on; this is a change. Each heartbeat is its own change
  today; the coalesced pass replaces that.
- With no broker configured nothing is published and every view is permanently
  `Unavailable`: nobody is online. A deployment without a broker is therefore not
  supported for counts, and its `/about` never accepts users: a deployment that
  serves players configures a broker.

**What retires.** `/ws` heartbeats no longer count for anything. The `/ws` socket,
its heartbeats and island assignment stay as they are for clients that use them,
and `engine.islands` and `engine.discovery` stay for that connector. The heartbeat
population in the statistics snapshot and its changes, and the
`archipelago.statistics.observations.v2` and `archipelago.statistics.producer.v2`
feeds, are deleted. The LiveKit occupancy check that serves admission and the
rehoming of orphaned rooms
([Recover LiveKit rooms left behind by a killed LiveKit server](2026-12-09-rehome-orphaned-livekit-rooms.md), proposed) stays; it
is not a count of who is online and is not retired with the World leg of social
presence.

**One view, honest states.** Every `serve` process turns its statistics reader into
one in-process view of the population, and every surface answers from that view and
from nothing else. Freshness is judged by the local receipt time of the last
applied update, so clock skew between processes does not matter.

| State | When | What every surface does |
|---|---|---|
| `Fresh` | an update was applied within 10 s and no gap is open | answers from the view |
| `Stale` | a gap is open, or the last update is older than 10 s and at most 30 s | answers from the last state |
| `Unavailable` | nothing applied for more than 30 s | answers as the table below says |

The 10 s bound is two checkpoint intervals: the checkpoint comes every 5 s, so a
healthy quiet stream always meets it. The 15 s of silence that the reader requires
before it accepts a replacement producer
([Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md))
falls inside `Stale` when the successor publishes within about 25 s of the
predecessor's last update; that is a target, not a guarantee, because a held lease
fails the successor's startup and upgrades stop the whole process.

An unknown count is never reported as a count where the shape can say unknown; on
a pinned integer field it reads 0 and the row names the signal that marks it
unknown. What an `Unavailable` view answers depends on who owns the shape:

- Shapes this repository owns (`/v1` and everything under the OpenAPI contract in
  `library/catalyst-api`) answer `user_count`, or their own count field, as `null`,
  and their clients show no number.
- Shapes pinned for external clients keep their types and mark unknown with the
  signal they already carry. External clients parse the count fields below as
  integers, so a `null` would break their whole page.

| Surface | Answer |
|---|---|
| Places `/v1` (`connected_addresses`, `user_count`) | `connected_addresses: null`, `user_count: null` |
| Events `/v1` | `connected_addresses: null`; the shape's own count field, if it has one, is `null` |
| Explore parity `/api/*` routes (places, events) | the integer `user_count` stays and reads 0, together with `connected_addresses: null`, which is what marks it unknown (events `connected_addresses` is `null` here too, not `[]`). The events `connected_addresses` field is declared as an array in the OpenAPI contract and in the generated Sites schema, which drops a row that fails it, so the implementing change makes the field nullable in the contract, the regenerated schema and the HUD type together, before any surface answers `null` there. Unity's place card reads `connected_addresses?.Length ?? user_count`, so on that route unknown still renders as 0 online |
| `/comms/peers`, `/hot-scenes`, `/islands`, `/parcels`, `/core-status` (legacy comms statistics, pinned) | HTTP 503 once the view is `Unavailable` (30 s), a client-facing status change that the rule requires; they carry no field that can say unknown. `/core-status` is the realm provider's health probe, so a main realm reads unhealthy at 30 s rather than 90 s. The discovery service keeps its last hot-scenes snapshot on a non-OK answer and so serves its last counts rather than none; that is its behaviour, not this ADR's |
| `/about`, `/realms`, `/main/about`, `bff.userCount` (pinned) | `usersCount` stays an integer and reads 0; `comms.healthy` turns false after 90 s, measured on the view's last update instead of the discovery beacon, and `/core-status` `healthy` follows the same rule. `acceptingUsers` is false while the view is `Unavailable`, so a realm never advertises capacity it cannot count |
| `/lambdas/explore/realms` `userParcels` | empty, with `usersCount` 0 from the same view (pinned shape, no health field) |
| Social online status | the last known state stands through `Stale` and `Unavailable`: nobody is flipped to offline and no event is emitted, because `ConnectivityStatus` is `ONLINE`, `OFFLINE` or `AWAY` with no unknown value and this decision adds none. The same holds for `onlyOnline=true` member lists. The hold ends after 5 minutes of `Unavailable`, when the state is too old to call anyone online and social marks everyone offline. When the view recovers, ordinary transitions follow. After a producer replacement (a Pulse restart) the new snapshot is near-empty but `Fresh`, so social holds its transitions for a 30 s grace window, which lets reconnecting clients appear before anyone is flipped to offline |
| Presence archive sampler | skips the sample, so history has a gap, never a zero row |
| HUD, lobby, Sites and ui3 | show no number for `null`; they do not take `max` of two sources. The bridge that maps `null` to `[]` for the HUD, and the unguarded `.length` calls behind it, change so that unknown is not read as 0 |

**Public shapes stay.** HTTP shapes, the `/ws` protocol and the Pulse client
protocol are unchanged, and the pinned Archipelago statistics shapes stay byte for
byte, except the `Unavailable` answer of the legacy statistics routes above (HTTP 503).
What changes is what the numbers mean: the legacy statistics routes list
native Pulse members instead of heartbeat peers, with lower-cased ids (the
2026-11-10 ADR keeps exact peer identifiers) and in no guaranteed order (it keeps
insertion order), with positions up to five seconds old,
and a place's count is the number of distinct wallets on its parcels now.

**Readers that are not online status.** These keep their sources and are not
exceptions to the rule, because none of them answers who is online:

- Credits room goals read `Presence::session_observed_at`, which says whether a
  LiveKit session was observed in a room; complete LiveKit roster reads own it and
  webhooks only invalidate it. It is a media-room fact, like `/scene-participants`.
- World admission and capacity, below.

**Readers that move to the view**, so that no answer reads two sources:

- The `/about` capacity gate (`under_capacity`) and `usersCount` read the view's
  total. The gate is advisory for the node; World admission is separate.
- `/live-data` and `/wallet/{w}/connected-world` (the map, friend location and lobby
  whereabouts read them), and the Sites place page's World totals, read World
  members from the view instead of LiveKit.
- Places `connected_addresses` and `user_count` come from the view alone: the rule
  that raises `user_count` to the LiveKit roster size (`fill_connected`) and the lobby's
  `max(connected_addresses.length, user_count)` are removed, so no answer takes two
  sources.
- The realm provider's `/main/about`, `/realms` and `bff.userCount` read the view's
  total, like `/about`.
- Worlds `/status` and Places `user_visits` read World members and parcel occupancy
  from the view (through the archive sampler for visits), not LiveKit `world_counts`
  and `scene_occupancy`; Events `connected_addresses` (`fill_connected`) reads the
  view too; `/core-status` `userCount` reads the view's total.
- The `dcl_connector_peers` gauge reads the view's total (or is retired) in the pull
  request that deletes `Snapshot.peers`, which it reads today.
- `userParcels` in `/lambdas/explore/realms` reads the parcel counts of the view
  instead of heartbeat peers, in the same response as `usersCount`.
- The Explore parity contract's rule that the mirrored headcount stands in when no
  presence snapshot exists
  ([Explore API parity contract](2026-11-05-explore-api-parity-contract.md))
  is removed: the view's `Unavailable` answer above replaces the stand-in.

**The named exception.** World admission and capacity stay on LiveKit occupancy
plus the unexpired grants in PostgreSQL, as in
[Reserve World capacity when issuing player tokens](2026-12-03-world-player-capacity.md).
Pulse cannot see Cast participants or grants that have not been redeemed, and the
realm and position it holds are claimed by the client, so a limit keyed on them
could be forged. That ADR is unchanged: capacity is resource accounting, not online status.

**Documented limits.**

- Counts cover this deployment only. Counting across several instances is later
  work.
- A World member whose position lies outside Pulse's parcel grid counts in the
  World total and on no parcel. Entering a World outside the grid is not expected to
  be possible.

**Landing.** The standing rule is that an internal contract changes atomically with
all its users (`services/catalyst/docs/crates/agents/review-method.md`, "A change
lands with everything it touches"). This change is a named, time-boxed exception,
for this series only: new fields and the new change type land first; readers move
one pull request at a time; an old field, change type or subject keeps its old
meaning until it is deleted, and is deleted in the same change as its last reader;
and no answer reads two sources. Client-facing contracts stay compatible
throughout, except the `Unavailable` answers listed above.

- **Exit condition.** The exception ends with the pull request that deletes
  `Snapshot.peers`, `Change::Peer` and `Change::Remove` and the observation and
  producer feeds, and that removes `PULSE_PUBLISH_MEMBERS` or defaults it to on. From then on the atomic rule applies again, and no pair of old and
  new forms remains.
- **Deploy order and gate.** The snapshot reader has no version check: it checks the
  frame magic and decodes. An old reader that meets an unknown change type drops the
  frame, sees a revision gap and waits for the next checkpoint, and it ignores an
  unknown snapshot field. The new fields therefore carry `serde(default)`, so new
  readers still accept an old Pulse's snapshots. A missing member table must not
  read as an empty one: `Snapshot.members` is optional (`Option<Vec<Member>>`), and
  a snapshot that carries none, whether from an old Pulse or from one with the
  setting below off, leaves the view `Unavailable` for member reads, never a `Fresh`
  zero. Pulse and `serve` ship as one binary and image, so the setting
  `PULSE_PUBLISH_MEMBERS`, off by default, holds Pulse back from publishing members
  until every `serve` replica runs a reader that decodes them. The gate is turned on
  in every environment before the first reader moves, and from then on it only goes
  one way: a rollback is a rollback of the image, which takes the readers back with
  it. Turning the setting off after readers have moved would make the table
  absent and leave every moved surface in its `Unavailable` form, `acceptingUsers`
  included, so it is not a rollback path. The gate is deleted, or its default
  becomes on, in the exit pull request above, so a node that never sets it does not
  advertise itself as closed.
- **Restart and lease.** A restarted Pulse publishes under a new producer. Readers
  keep serving the old producer's last state as `Stale` until 15 s of silence and a
  complete snapshot from the new one, then switch to a view that is low until clients
  reconnect. A Pulse that loses its deployment lease
  ([Pulse generation fencing](2026-11-16-pulse-generation-fencing.md)) is cancelled
  locally and publishes nothing; the successor's snapshot is accepted by the same
  replacement rule.

## Relation to earlier decisions

- [Pulse owns Archipelago statistics](2026-11-10-pulse-archipelago-statistics.md) is
  extended for its carrier and superseded for its population: native connections
  now are the peers, a peer leaves when its session ends, and the heartbeat
  population and its feeds are removed. Pulse's ownership of the population, the
  read-only view in `serve`, content enrichment and the compatibility pins stay.
- [World presence counts as online](2026-11-21-world-presence-counts-as-online.md):
  routing social through the view replaces that ADR's whole topology union, its
  Genesis island leg as well as its World LiveKit leg, so a wallet is online because
  it is in the view. Its rule that prefixed identities do not count no longer applies, since the leg it governed is gone; Pulse identities are wallets only.
  `comms.room_events.v1` stays for its other consumers.
- [Reserve World capacity when issuing player tokens](2026-12-03-world-player-capacity.md)
  is unchanged, as above.

## Consequences

- One writer, one identity and one observation answer every online question, so
  two surfaces no longer disagree on the same clock once the exit pull request has
  landed; until then the old sources still answer where their readers have not moved.
- Pulse is a single process per deployment. When it is down the counts age to
  `Stale` and then `null` instead of silently reading 0; a restart repopulates the
  view as clients reconnect, and the count is low, not frozen, until then.
- Every supported client connects to Pulse, so a connection that only uses `/ws` is
  not online.
- Realm and position are claimed by the client, as heartbeats were. One wallet is
  one member, so inflating a count takes many wallets, and admission is not keyed
  on them.
- A native session whose transport dies ends by itself: the ENet peer timeout is 5 s
  (`pulse/transport/host.rs`) and the QUIC idle timeout is 30 s with keepalive
  (`pulse/transport/webtransport/quic.rs`); each raises a disconnect that removes
  the member. No separate idle expiry exists.
- Documents that describe the old sources change with the code: `pulse-rust-migration.md`,
  `comms-crate.md`, `worlds-compatibility.md` and `docs/places.md`. The capacity ADR
  is itself still proposed and is not changed here.
- LiveKit rosters (`/scene-participants`, scene-room routes) remain facts about
  media rooms, not online status.
- Code and agent documentation change with the code, not with this ADR: the module
  comment of `pulse/statistics.rs` ("never a source of admission or native
  membership") and the paragraphs of `AGENTS.md` on the statistics population
  ("without peer expiry") and on social online status.
- The presence archive becomes a sampler of the view; its routes and shapes stay.
  The collector's LiveKit roster fan-out and its world counts leave the count path
  and are not sampled; only the view feeds history.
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
