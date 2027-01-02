# Pulse metrics

Pulse serves its series at `GET /metrics` on the address in `PULSE_METRICS_BIND` (default
`127.0.0.1:5005`). Prometheus scrapes it as the `catalyst-pulse` job, one target per Pulse process.
The port opens once Pulse holds its deployment lease, so a target that is down can be a Pulse that
is [waiting to start](../comms/comms-crate.md#deployment-generation-ownership).
Every family on this page except `pulse_enet_socket_errors_total` (below) renders once it opens,
before its first event. The largest is `pulse_peer_rtt_seconds`: 14 transport and region pairs of
13 series each (182 series). The shared `process_*` families are extra.
This page does not list every family Pulse registers. These have no section here:
`pulse_avatar_admissions_total`, `pulse_cluster_lookups_total`,
`pulse_scene_listener_aoi_clipped_total`, `pulse_scene_listener_parcels`,
`pulse_statistics_members`, `pulse_statistics_members_change_bytes`,
`pulse_statistics_checkpoint_bytes` and `pulse_statistics_forced_recoveries_total`.
`pulse_cluster_lookups_total` counts only decoded plain cluster lookups, so it is not the
denominator for `pulse_cluster_lookups_refused_total`, which covers all four lookup kinds.

The C# server exported its series with a `dcl_pulse_` prefix. Every series here starts with
`pulse_`: a query that selected `dcl_pulse_<name>` selects `pulse_<name>`, unless the table below
says otherwise. Every series renders as soon as the port opens, a counter or gauge at 0 and a histogram or
summary with a count of 0, so a rate or a ratio reads `0`, not `no data`, before its first event.
A gauge reads 0 until its first pass or event sets it, which is also its value while the feature it
measures (clustering, NATS, scene listeners) is off. The exception is
`pulse_enet_socket_errors_total{operation,kind}`, whose `kind` is whatever I/O error kind the socket
reported, so it has no closed set to register: each of its series appears with its first error.
Every other label comes from a closed set; no series carries a peer, wallet, address, room or
realm.

## Connections and disconnects

`pulse_disconnects_total{reason}` counts each connection the server chose to end or refuse, once,
when it first decided to. `reason` is the disconnect code the client receives, one of:
`graceful`, `auth_timeout`, `auth_failed`, `duplicate_session`, `banned`, `server_full`,
`pre_auth_ip_limit_exhausted`, `pre_auth_budget_exhausted`, `input_rate_exceeded`,
`discrete_event_rate_exceeded`, `invalid_input_field`, `invalid_emote_field`,
`invalid_teleport_field`, `handshake_replay_rejected`, `invalid_handshake_field`,
`packet_corrupted`, `ip_connection_limit_exceeded`, `scene_listener_ip_limit_exceeded`,
`invalid_scene_listener_field`, `scene_listener_grant_rejected`.

`graceful` is never counted. The server sends it only in closes it does not count: a shutdown, a
WebTransport session that the WebTransport thread ends because it could not queue an application
relay frame to the session's reliable stream, and a peer with too much waiting for it
(`pulse_backlogged_disconnects_total` below). Those still count as closed. A
connection the client or the transport ended also counts as closed but not as a disconnect. A
refusal at connect time counts as a disconnect for a connection that was never opened. Several
reasons can end either kind of connection: the pre-auth, IP limit and `server_full` reasons are also
used at handshake time, on a connection that was admitted. So closes minus disconnects is only an
estimate of the connections the server did not choose to end; it is exact for no single reason.

| Series | Type and labels | Notes |
|---|---|---|
| `pulse_disconnects_total` | counter `reason` | As above. |
| `pulse_connections_opened_total` | counter `transport` = `enet`, `webtransport` | A connection admitted to the server. |
| `pulse_connections_closed_total` | counter `transport` | An admitted connection released. |
| `pulse_connections` | gauge `transport` | Opened minus closed, set once per base tick. |
| `pulse_admission_closed` | gauge | 1 when the [replay journal failed](../comms/pulse-replay-state.md#a-write-fails-while-pulse-runs), so Pulse refuses every new player until it restarts; otherwise 0. [Alert](../../../../infra/monitoring/README.md#pulse-admission-alerts) on 1. |
| `pulse_replay_journal_wait_seconds` | gauge | How long records have waited without the [replay journal](../comms/pulse-replay-state.md#a-write-hangs-while-pulse-runs) finishing a write, sampled once per base tick; 0 when none waits or the journal failed. [Alert](../../../../infra/monitoring/README.md#pulse-admission-alerts) when it keeps growing. |

## Handshakes and dropped input

`pulse_handshakes_total{protocol,outcome}` counts handshake steps; `protocol` is `legacy`. One
admission records `player_attempt` or `listener_attempt`. Most attempts then end in one of the
outcomes below, but not all. A banned wallet, a replay-table duplicate (`handshake_replay_rejected`),
an invalid initial state, a scene listener over its IP limit, a ban found when a held admission is
released, a peer that left before its admission was applied, and a handshake sent to a peer that
is already authenticated or not awaiting authentication record no outcome. They appear, if
anywhere, in `pulse_disconnects_total` or `pulse_messages_ignored_total`. So `attempt - accepted - sum of
outcomes` is not zero. A repeated identical handshake from an admitted peer is answered again and is
not a new acceptance.

| Outcome | Meaning |
|---|---|
| `player_accepted`, `listener_accepted` | The peer was admitted as a player or as a scene listener. |
| `verify_failed` | The auth chain did not verify; the peer gets a failure reply and may retry. |
| `attempts_exceeded` | The peer used its handshake attempts; it is disconnected with `auth_failed`. |
| `replay_forgotten`, `replay_future_dated` | The signature is older than the replay window, or dated ahead of the server clock; the peer gets a failure reply. |
| `replay_capacity`, `replay_storage` | The replay table is full, or its journal failed; the peer is disconnected with `server_full`. |
| `replay_source_quota`, `replay_whitelisted_quota`, `replay_wallet_quota` | A replay-table quota refused the handshake. |
| `listener_build_failed` | The scene listener's area of interest could not be built. |
| `listener_not_allowed`, `grant_out_of_scope`, `grant_overlap_over_area`, `grant_malformed`, `grant_signature`, `grant_signer`, `grant_expired`, `grant_session`, `grant_session_expired` | A scene listener was refused or ended on its grant or allow list. |
| `held_packets_overflow` | A peer sent too much while its handshake awaited the replay journal. The peer is then disconnected with `input_rate_exceeded`, or with `server_full` if the replay journal failed first (an admission then also records `replay_storage`). |

`pulse_messages_ignored_total{transport,reason}` counts messages from a connected peer that the
server dropped without a reply or a disconnect. `reason` is `unauthenticated`, `pending_disconnect`
(the peer is already being ended), `relay_not_enabled`, `not_pending_auth`, `already_authenticated`,
`wrong_channel`, `scene_content_rate`, `avatar_not_admitted`, `empty_message`, `input_rate` or
`resync_rate`.
`not_pending_auth` is defensive and is expected to stay at 0: a handshake from a peer that is
missing or being ended counts as `unauthenticated` or `pending_disconnect`, and a new one from an
authenticated player counts as `already_authenticated`.
An input burst over budget counts as `input_rate` for each dropped packet. Sustained overflow
ends the connection and counts once under `pulse_disconnects_total{reason="input_rate_exceeded"}`.
A `resync_rate` drop never ends the connection: the client asks again.

`pulse_corrupted_packets_total{transport}` counts packets that failed to decode, malformed
WebTransport input (a stream frame over the message cap but within twice it, or a datagram too short
for its header) and ENet packets over 4096 bytes, whether or not they ended the connection. All of
these are charged to the corruption budget except an ENet packet over 8192 bytes, which ends the
connection at once. A WebTransport stream frame over twice the message cap ends the connection
without being counted here. With `PULSE_WT_MAX_MESSAGE_BYTES` at its 4096 default, a frame that
carries an application relay field (join, leave or send; fields 12 to 14) over 4096 bytes is an
over-cap frame like any other. Only when the cap is raised above 4096 does such a message reach
the server; it is then counted and ends the connection at once.

`pulse_webtransport_drops_total{kind}` counts what the WebTransport host dropped: `datagram_stale`
(an inbound datagram), `datagram_oversize` and `message_oversize` (outbound sends over their size
cap, so a server-side problem, not client abuse), and `refused_full`, a session refused because
the host was full, which also counts as `pulse_disconnects_total{reason="server_full"}`. These
series are recorded once per base tick.

`pulse_backlogged_disconnects_total{transport}` counts peers disconnected because the reliable
messages waiting for them passed a limit: their own (12 MiB on ENet, 8 MiB on WebTransport), or the
128 MiB for all peers while their queue was the longest. The client reconnects.

## Transport traffic

`pulse_transport_received_bytes_total{transport}` and `pulse_transport_received_packets_total{transport}`
count the payload of every packet a transport delivers to the server as a `Receive` event, when it
arrives: a packet held behind a pending handshake is counted on arrival, not again when it is
replayed. This includes packets the server then drops or treats as corrupt. Input that never
reaches the server as `Receive` is not counted here. For WebTransport that is short datagrams,
stream frames over the size cap and stale datagrams (the last are in
`pulse_webtransport_drops_total`). For ENet it is a packet refused at the receive limit, which
arrives as `Event::ReceiveLimitExceeded`, so a flat received series does not mean no ENet input. `pulse_transport_sent_bytes_total{transport}` and
`pulse_transport_sent_packets_total{transport}` count the payload of packets handed to a transport.
For ENet that is a packet ENet accepted into a peer's queue. For WebTransport it is a datagram the
session accepted, or a reliable frame at the moment its write to the stream completes; a frame
queued behind a failed write is never written and counts as a failure. A packet that failed to send
counts as a failure, not as a sent packet.

Bytes are payload: they exclude ENet and QUIC headers and the 4-byte WebTransport stream frame
header. To estimate wire traffic, use bytes + K x packets, with K = 38 for ENet, 57 for WebTransport
out and 62 for WebTransport in (the constants the C# server's wire estimate used; they are
approximate, for example they understate a WebTransport reliable stream packet).

`pulse_transport_send_failures_total{transport,kind}` counts packets the server meant to send and the
transport could not, except `would_block`, which counts datagrams the socket refused. `kind` is
`rejected` (ENet refused to queue the packet; a WebTransport session refused it, a reliable write
failed on the wire, or a reliable frame was queued behind a failed write and dropped), `would_block`
(the ENet socket had no room for a datagram; ENet may still retry and deliver the packet),
`unknown_peer` (the WebTransport host had no session for the peer), `host_stopped` (the
WebTransport thread had stopped) or `application` (an application relay delivery
could not be queued; counted once there, not again under another kind).

A WebTransport peer that is leaving can add to two kinds. Frames still queued when its session
closes, a datagram sent to a session that is closing, and a reliable frame queued after its
session has started closing, are `rejected`. On the application path that last case also makes
the host close the session. A send that finds no
session for the peer, because the host has already released it, is `unknown_peer`. ENet counts
nothing for a player message to a peer that is not connected. A relay delivery to a peer that is
not connected is counted as `application` on ENet. On WebTransport it is `application` when the
peer is already unknown at queue time and `unknown_peer` when the thread finds no session.

`pulse_outgoing_drain_cycle_seconds{loop}` is a histogram of the time to drain outgoing messages,
for non-empty passes only: `server` is one flush of the server's outbox to the transports, and
`webtransport` is one pass over the WebTransport thread's command queue that drained at least one
command. Buckets run from 50 microseconds to 100 milliseconds. The WebTransport histogram records at most
4096 samples per base tick and drops the rest; nothing counts the dropped samples.

All of these are recorded once per base tick.

## Messages and deltas

`pulse_messages_received_total{type}` counts the client messages the server decodes, once each, by
arm: `handshake`, `input`, `resync`, `profile_announcement`, `emote_start`, `emote_stop`,
`teleport`, `scene_listener_handshake`, `scene_listener_update`, `application_join`,
`application_leave`, `application_send` and `scene_content`. A message is counted when it decodes,
before any check on its sender: messages the server then ignores or rejects are included, and a
packet that fails to decode is counted only as corrupt. A packet held behind a pending handshake
is decoded, and so counted, when it is replayed; one dropped while held is never counted.

`pulse_messages_sent_total{type}` counts the server messages a transport took, by arm:
`handshake`, `player_state_full`, `player_state_delta`, `player_joined`, `player_left`,
`player_profile_version_announced`, `emote_started`, `emote_stopped`, `teleported`,
`player_state_delta_batch`, `player_state_delta_batch_baseline`, `application_join_result`,
`application_peer_joined`, `application_peer_left`, `application_data`, `application_send_failed`
and `scene_content_key`. ENet takes a message when it queues it to a connected peer and does not
refuse it, the point at which `pulse_transport_sent_packets_total` counts the packet; a message to a
peer that is not connected, or that ENet refused, is not counted here (a refusal is a `rejected`
send failure). WebTransport takes a message when it is queued to the WebTransport thread, before that
thread sends it, while `pulse_transport_sent_packets_total` counts the packet when its datagram is
sent or its stream write completes. So a message to a peer whose session ended before the thread
reached it counts here and also as an `unknown_peer` or `rejected` send failure. These rules hold for the player
and the application paths alike. A batch is one message.

`pulse_deltas_sent_total{tier}` counts the player state deltas sent, for each area-of-interest tier
(`0`, `1`, `2`), whether sent alone or inside a batch, including deltas answering a resync. A delta
is counted when it is queued for an observer, so one that is later lost on a transport is still
counted.

`pulse_delta_staleness_seconds{tier}` is a histogram of the time from a snapshot being published to
the delta for it being queued for an observer, for steady-state deltas only: a delta answering a
resync is not recorded, because its target can be arbitrarily old. The histogram is sampled: in
each base tick a tier keeps at most 256 samples, one steady-state delta in k, where k is the number
of the tier's steady-state deltas in the last tick that sent it any, divided by 256 and rounded up.
So its buckets and quantiles describe staleness, but its `_count` is the number of samples, not of
deltas: `pulse_deltas_sent_total` counts every delta. Staleness is measured on the simulation
clock that stamps snapshots, in whole milliseconds. A snapshot stamped after the simulation's
current time records 0. A subject that leaves interest keeps its view for 3 to 4 s at the default 50 ms base tick. If it comes
back in that time, its delta counts as steady-state and can be a few seconds old, past the top
bucket. So can the delta of a subject that stopped while a slow WebTransport link was sent no
positions. Such deltas are included. Buckets run from 1 millisecond to 1.024 seconds.

All of these are recorded once per base tick.

## Peer round-trip time

`pulse_peer_rtt_seconds{transport,region}` is a histogram of the round-trip time of a connected
peer's transport connection. Every 5 seconds, each connected peer adds one sample, pending
authentication or admitted. A WebTransport peer adds none until the transport thread has an
estimate for it. `transport` is `enet` or `webtransport`; `region` is the continent of
the peer's address (`af`, `as`, `eu`, `na`, `oc`, `sa` or `unknown`), resolved once when the
connection opens (see [peer region data](#peer-region-data)). All 14 series render at 0 from
process start. Buckets are 15, 30, 50, 75, 100, 150, 200, 300, 500 and 1000 milliseconds, in
seconds.

An ENet sample is ENet's smoothed round-trip time for the peer. A WebTransport sample is the
smoothed round-trip time of its QUIC connection as the WebTransport thread last read it, at most 5
seconds old; the thread also reads it when the peer connects, so a first sample can be that
connection-time estimate. ENet replaces its 500 millisecond default with a measured time before a
peer counts as connected, so that default is never sampled. A connection that has ended is no
longer sampled.

### Peer region data

Pulse reads three files from the folder `PULSE_GEO_DB_DIR` names, once at startup:

- `geo-whois-asn-country-ipv4-num.csv` and `geo-whois-asn-country-ipv6-num.csv`, rows of
  `start,end,country` with decimal integer bounds, from the npm package
  [`@ip-location-db/geo-whois-asn-country`](https://github.com/sapics/ip-location-db). The data
  is derived from statistics of the Number Resource Organization (NRO) and licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), with attribution to
  [nro.net](https://www.nro.net/); the package's `NRO_LICENSE` says so, although its metadata
  lists CC0-1.0.
- `countryInfo.txt`, which maps each country to its continent, from
  [GeoNames](https://www.geonames.org/) (`download.geonames.org/export/dump/countryInfo.txt`),
  released under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Attribution: country
  and continent data from GeoNames, https://www.geonames.org.

Pulse reads only those three files and ignores anything else in the folder. The image folder also
holds `NRO_LICENSE`, copied from the package, and a `NOTICE` naming both attributions.

A country the continent file does not list, Antarctica and any address outside the ranges read as
`unknown`, and so does a loopback, private, link-local, shared (100.64.0.0/10) or multicast
address, even where the ranges list one. An IPv4-mapped IPv6 address is looked up as IPv4. Where
the ranges overlap, the most specific listing answers. If a file is missing, unreadable or
malformed, Pulse logs one warning, resolves every address as `unknown` and starts normally.

The `foundation-apis` image carries pinned copies in `share/dcl-one/geo` and sets
`PULSE_GEO_DB_DIR` to that folder (`pulseGeoDb` in `infra/containers/images.nix`). Nix checks the hash of each source.

- The npm package at one version. The URL is
  `https://registry.npmjs.org/@ip-location-db/geo-whois-asn-country/-/geo-whois-asn-country-<version>.tgz`.
  Update the version in the file name and URL, and set `hash` to the value that
  `nix store prefetch-file <url>` prints for the `.tgz`. Upstream has deprecated npm publishing:
  the package's README opens with a notice about data bugs. The data at the pinned version is what
  Pulse ships today, and the source to replace it with is still to be decided.
- `infra/containers/geo/countryInfo.txt` contains the unmodified GeoNames table.
  Its bytes match the archived 20261118110012 snapshot. To refresh, download
  `https://download.geonames.org/export/dump/countryInfo.txt` to that path and preserve
  the original line endings. Review the changed rows and update `countryInfo.sha256`
  in `infra/containers/images.nix` using `nix hash file infra/containers/geo/countryInfo.txt`.

After an update, check the files against the code with the ignored test
`PULSE_GEO_DB_DIR=<folder with the three files> cargo test -p catalyst-comms --lib -- --ignored real_data`
from `services/catalyst`.

## Capacity and runtime

The queue depth, application budget, IP limiter and runtime gauges are set once per base tick, from
the state at that moment; the recovery gauges are set at the end of each cluster pass.

`pulse_transport_queue_depth{transport="webtransport",direction}` is the number of items waiting
between the server and the WebTransport thread: `in` is the events the thread has produced and the
server has not yet read, `out` the commands the server has issued and the thread has not yet
drained. ENet is serviced inside the server loop and has no queue to measure, so it has no series.
These are not the C# message pipe: the C# `incoming_queue_depth` and `outgoing_queue_depth` measured
that pipe between the transports and the simulation.

`pulse_application_budget_used_bytes{transport,kind}` is the bytes of a transport's global send
budget held by application-relay packets until the transport releases them: WebTransport once the
stream write is done, ENet once it frees the packet, which for a reliable packet is when the peer
acknowledges it, so a slow or lossy ENet peer keeps the value up after everything was
transmitted. `kind` is `data` for
ordinary packets and `control` for the reserve that lets control messages through when the data
budget is full. The value includes a per-packet overhead, so it is more than the queued payload:
each queued packet is charged its size plus 64 bytes, and WebTransport adds 4 for the stream frame
header. The budgets are 8 MiB (data) and 2 MiB (control) per transport.

`pulse_ip_limiter_tracked_ips` is the number of source addresses holding at least one connection in
the per-address limiter. `pulse_ip_limiter_whitelist_bypass_total{class}` counts connections that a
whitelisted address was allowed past its cap, for `class` `player` or `scene_listener`. It counts
only while the limit is enforced and the address is at its cap, and only for a connection that is
admitted: one refused afterwards (the server is full, or the pre-auth limit) counts nothing.

`pulse_simulation_tick_overruns_total` counts base ticks whose simulation work took strictly longer
than the base tick period. The duration is the one `pulse_simulation_tick_duration_seconds` records.
The Rust and C# overrun counts are not directly comparable. Rust times more work per tick, which
pushes its count up; it takes one sample per base tick, which pulls it down. Missed ticks are not
replayed (`MissedTickBehavior::Delay`), so a saturated loop counts an overrun on every tick, while
`pulse_simulation_tick_delay_seconds` shows only how late each tick started and does not accumulate.
After a tick that took more than four fifths of its period the next one starts a fifth of a period
later, so that the loop reads what the clients sent in between.

`pulse_recovery_pending_operations` is the takeover operations still awaiting completion across the
retained recovery records, and `pulse_recovery_capacity_blocked` is 1 while recovery capacity blocks
credential eligibility: a wallet was refused because the ledger is full, or a record is blocked
behind its pending takeovers while its wallet is still assigned. Both are set at the end of each
cluster pass. Retained recovery history is never evicted to admit a new wallet.

`pulse_cluster_lookups_refused_total{reason}` counts lookup requests that the server received and
answered with nothing, for every lookup subject it serves: cluster lookups, selection view requests,
fenced lookups and selection retirement lookups. `reason` is `generation_lost` (the Pulse generation
was revoked), `reply_subject` (the request named no private reply inbox), `view_mismatch` and
`no_view_page` (a selection view request for another generation, or with no page to serve),
`fenced_generation` (a fenced lookup for another generation), `not_found` (nothing recorded for the
wallet and session) and `decode_failed` (the subject or payload did not decode). Every reply is
bounded where it is built, so a lookup whose reply would exceed the 64 KiB limit counts as
`not_found`, and a view page as `no_view_page`. A lookup that is answered is counted by `pulse_cluster_lookup_submitted_total`,
not here.

`pulse_runtime_workers`, `pulse_runtime_alive_tasks` and `pulse_runtime_global_queue_depth` are the
worker threads, live tasks and global queue length of the async runtime that runs the server.

Process CPU, memory and start time come from the shared `process_*` families that every dcl-one
service serves. On Linux and Windows these are `process_cpu_seconds_total` (with its user and system
parts), `process_resident_memory_bytes` (the working set on Windows) and
`process_start_time_seconds`. Linux alone adds `process_heap_bytes`, `process_virtual_memory_bytes`,
`process_open_fds` and `process_max_fds`. Uptime is `time() - process_start_time_seconds`.

## Legacy series

| Legacy series | dcl-one series | Status | Notes |
|---|---|---|---|
| `active_peers` | `pulse_connections` | replaced | Per transport; sum over `transport` for the old total. That sum equals `pulse_admitted_connections`. |
| `peers_connected_total` | `pulse_connections_opened_total` | replaced | Per transport. |
| `peers_disconnected_total` | `pulse_connections_closed_total` | replaced | Counts every release, the server's choice or not. |
| `pre_auth_ip_limit_refused_total` | `pulse_disconnects_total{reason="pre_auth_ip_limit_exhausted"}` | replaced | Wider than the C# counter, which counted only the pre-auth admission check: this reason also counts handshake replay-table quota refusals. |
| `pre_auth_refused_total` | `pulse_disconnects_total{reason="pre_auth_budget_exhausted"}` | replaced | Wider than the C# counter, for the same reason. |
| (none) | `pulse_disconnects_total{reason="server_full"}` | new | Admission capacity, and also handshake replay capacity or storage. |
| `pre_auth_in_flight` | `pulse_pending_auth_connections` | same meaning | |
| `ip_limit_refused_total{class}` | `pulse_disconnects_total{reason="ip_connection_limit_exceeded"}` and `{reason="scene_listener_ip_limit_exceeded"}` | replaced | One reason for each class. |
| `banned_refused_total` | `pulse_disconnects_total{reason="banned"}` | replaced | Also counts a connected wallet banned later. |
| `handshake_replay_rejected_total` | `pulse_disconnects_total{reason="handshake_replay_rejected"}` | replaced | |
| `input_rate_throttled_total` | `pulse_messages_ignored_total{reason="input_rate"}` and `pulse_disconnects_total{reason="input_rate_exceeded"}` | replaced | The first counts each dropped input. The second counts connections ended for sustained overflow, or for sending too much while a handshake was held. |
| `discrete_event_throttled_total` | `pulse_disconnects_total{reason="discrete_event_rate_exceeded"}` | replaced | |
| `field_validation_failed_total` | `pulse_disconnects_total{reason=~"invalid_.*_field"}` | replaced | Matches the input, emote, teleport, handshake and scene-listener reasons. |
| `handshake_attempts_exceeded_total` | `pulse_handshakes_total{outcome="attempts_exceeded"}` | replaced | The peer is then disconnected with `auth_failed`; the outcome tells this cause apart from the others. |
| `corrupted_packet_total` | `pulse_corrupted_packets_total` | replaced | Per transport. Counts every packet charged to the corruption budget (a decode failure, a 4097 to 8192 byte ENet packet, a WebTransport frame that failed to decode) and every ENet packet over the receive limit, whether or not it ends the connection. |
| `unauth_messages_skipped_total` | `pulse_messages_ignored_total{reason="unauthenticated"}` | replaced | Per transport. The same family counts the other reasons a message is dropped. |
| `bytes_received_total`, `packets_received_total` | `pulse_transport_received_bytes_total`, `pulse_transport_received_packets_total` | replaced | Per transport, payload only. Wider than the C# counters, which skipped an ENet packet over the receive limit and a packet from an unknown slot; these count every packet the transport delivers as a `Receive` event (WebTransport short datagrams, over-cap frames and stale datagrams never reach it). |
| `bytes_sent_total`, `packets_sent_total` | `pulse_transport_sent_bytes_total`, `pulse_transport_sent_packets_total` | replaced | Per transport, payload only. The C# counters also counted a packet whose send failed; these count only packets handed to the transport. |
| `send_failures_total` | `pulse_transport_send_failures_total{kind}` | replaced | Per transport and kind. The C# counter was one number per transport; it counted an ENet send error, an oversized WebTransport message and a WebTransport send that returned false. An oversized message is now `pulse_webtransport_drops_total{kind="message_oversize"}` or `{kind="datagram_oversize"}`, not a send failure. |
| `incoming_messages_total{type}` | `pulse_messages_received_total{type}` | replaced | Counted when a message decodes, as in C#, before any check on its sender. The `type` values are the Rust message arms, which also include the application relay and `scene_content`. |
| `outgoing_messages_total{type}` | `pulse_messages_sent_total{type}` and `pulse_deltas_sent_total{tier}` | replaced | C# counted a message when it was enqueued, so a message it counted can be missing here when its peer was gone or ENet refused it. Deltas are batched, so the C# `type="player_state_delta"` count is `pulse_deltas_sent_total` summed over `tier`, not `pulse_messages_sent_total{type="player_state_delta"}`, which counts only deltas sent alone. The `type` values are the Rust message arms, which also include batches and the application relay. |
| `delta_staleness_ms{tier}` | `pulse_delta_staleness_seconds{tier}` | replaced | Seconds, not milliseconds; buckets from 1 millisecond to 1.024 seconds. Steady-state deltas only, as in C#. C# recorded every such delta; this server keeps at most 256 samples per tier per base tick, so `_count` is not the delta count. |
| `incoming_queue_depth`, `outgoing_queue_depth` | `pulse_transport_queue_depth{transport="webtransport",direction}` | replaced | Measures a different queue. C# counted its MessagePipe between the transports and the simulation, which the Rust server does not have; this gauge counts the WebTransport event channel (`in`) and command channel (`out`) between the server and the WebTransport thread. ENet has no series. |
| `outgoing_drain_cycle_us` | `pulse_outgoing_drain_cycle_seconds{loop}` | replaced | Seconds, not microseconds, with the same non-empty-only rule; one series for the server's outbox flush and one for the WebTransport thread's queue. |
| `wt_datagrams_dropped_stale_total` | `pulse_webtransport_drops_total{kind="datagram_stale"}` | replaced | |
| `wt_datagrams_dropped_oversize_total` | `pulse_webtransport_drops_total{kind="datagram_oversize"}` | replaced | |
| (none) | `pulse_webtransport_drops_total{kind="message_oversize"}` and `{kind="refused_full"}` | new | |
| (none) | `pulse_backlogged_disconnects_total` | new | Per transport. |
| `scene_listener_connected`, `scene_listener_forbidden_messages_dropped_total`, `scene_listener_visible_subjects_sum`, `scene_listener_visible_subjects_count` | `pulse_scene_listener_connected`, `pulse_scene_listener_forbidden_messages_dropped_total`, `pulse_scene_listener_visible_subjects` | same meaning | Same names with the `pulse_` prefix. The C# `_sum` and `_count` are the `_sum` and `_count` series of the summary `pulse_scene_listener_visible_subjects`, which also has quantiles and no buckets. |
| `clusters`, `cluster_peers`, `cluster_size`, `cluster_size_max`, `cluster_passes_total`, `cluster_pass_duration_us_total`, `cluster_reassignments_total`, `cluster_takeovers_total` | `pulse_` plus the same name | same meaning | |
| `cluster_recovery_retained_wallets` | `pulse_recovery_wallets` | replaced | Renamed. |
| `cluster_recovery_pending_operations` | `pulse_recovery_pending_operations` | same meaning | Takeover operations not yet completed, summed over every retained record. Set at the end of each cluster pass. |
| `cluster_recovery_capacity_blocked` | `pulse_recovery_capacity_blocked` | same meaning | 1 while a wallet was refused for capacity in the last pass or a record is blocked behind pending takeovers while its wallet is still assigned. `pulse_recovery_refused_total` counts the admissions refused for capacity. |
| `nats_published_total`, `nats_publish_failed_total`, `nats_dropped_total`, `nats_superseded_total`, `nats_reconnects_total`, `nats_connected` | `pulse_` plus the same name | same meaning | |
| `nats_assignment_requests_rejected_total` | `pulse_cluster_lookups_refused_total{reason="reply_subject"}` | replaced | A lookup request with a missing or non-inbox reply subject, as in C#, but for every lookup subject the server serves (cluster lookups, selection view, fenced and retirement requests), where C# counted only `peer.*.cluster_assignment` requests. The same family counts the other reasons a lookup gets no answer. |
| `nats_assignment_requests_throttled_total` | none | not carried | The Rust server has no rate limit on lookup requests. |
| `ip_limit_whitelist_bypass_total` | `pulse_ip_limiter_whitelist_bypass_total{class}` | replaced | Split by `player` and `scene_listener`; sum over `class` for the old total. Both count a whitelisted connection admitted at its cap, while the limit is enforced. |
| `ip_limit_tracked_ips` | `pulse_ip_limiter_tracked_ips` | same meaning | Source addresses holding at least one connection. |
| `tick_duration_us` | `pulse_simulation_tick_duration_seconds` | replaced | Seconds, not microseconds. One sample per server base tick, timing the whole tick (relay maintenance, delivery, `run_tick` and listener grants); C# recorded one per simulation worker per tick, timing only `SimulateTick`. Buckets run from 1 millisecond to 5 seconds, where C# ran from 50 microseconds to 100 milliseconds. `pulse_simulation_tick_delay_seconds`, the lateness of the tick's start, has no C# counterpart. |
| `tick_overruns_total` | `pulse_simulation_tick_overruns_total` | replaced | One count per server base tick whose whole tick took strictly longer than the base tick; C# counted per simulation worker, timing only `SimulateTick`, so the counts are not directly comparable (see the prose above). |
| `interest_snapshot_evicted_total` | none | not carried | The simulation keeps no accepted sequence per interest entry and reads each subject's latest snapshot in the same tick it collects interest, so there is no fallback to count. Misses in the snapshot ring are not counted. |
| `process_working_set_bytes` | `process_resident_memory_bytes` | replaced | The shared process family: the working set on Windows, resident memory on Linux. |
| `process_private_memory_bytes` | none | not carried | `process_heap_bytes` and `process_virtual_memory_bytes` are the nearest. |
| `process_cpu_seconds_total` | `process_cpu_seconds_total` | same meaning | The shared family; fractional seconds, where C# truncated to whole seconds. |
| `process_uptime_seconds` | `time() - process_start_time_seconds` | replaced | Computed in the query. |
| `dotnet_threadpool_worker_active`, `dotnet_threadpool_io_active` | `pulse_runtime_workers`, `pulse_runtime_alive_tasks`, `pulse_runtime_global_queue_depth` | replaced | The async runtime's worker threads, live tasks and global queue, not the .NET pool's active threads. The runtime has no separate IO pool. |
| `dotnet_gc_collections_total`, `dotnet_gc_heap_size_bytes`, `dotnet_gc_allocated_bytes_total` | none | not carried | The Rust server has no garbage collector. `process_heap_bytes` is the size of the process's data segment. |
| `resync_seq_gap` | `pulse_resync_seq_gap` | same meaning | Same buckets. |
| `peer_rtt_ms{region}` | `pulse_peer_rtt_seconds{transport,region}` | replaced | Seconds, not milliseconds, with the same buckets. The C# server sampled ENet peers only; this one samples both transports and adds the `transport` label, so sum over `transport` for the old series. Both sample every 5 seconds and resolve the region once, when the connection opens. Region data comes from `PULSE_GEO_DB_DIR` (the C# server read the `GeoDbDirectory` option, default `geodb`, next to the executable). This server also reads a private or loopback address as `unknown`, where C# looked it up in the ranges, and starts every region as `unknown` unless all three data files load, where C# skipped a malformed row or a missing IPv6 file and kept the rest. |

The C# server kept one counter per kind of refusal. Here each is a `reason` of
`pulse_disconnects_total`, which also counts the reasons the C# server had no counter for.
