# Pulse metrics

Pulse serves its series at `GET /metrics` on the address in `PULSE_METRICS_BIND` (default
`127.0.0.1:5005`). Prometheus scrapes it as the `catalyst-pulse` job, one target per Pulse process.
The port opens once Pulse holds its deployment lease, so a target that is down can be a Pulse that
is [waiting to start](../comms/comms-crate.md#deployment-generation-ownership).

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

`graceful` is never counted. The server sends it only in two closes it does not count: a shutdown,
and a WebTransport session that the WebTransport thread ends because it could not queue an
application relay frame to the session's reliable stream. That session still counts as closed. A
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

## Handshakes and dropped input

`pulse_handshakes_total{protocol,outcome}` counts handshake steps; `protocol` is `legacy`. One
admission records `player_attempt` or `listener_attempt`. Most attempts then end in one of the
outcomes below, but not all. A banned wallet, a replay-table duplicate (`handshake_replay_rejected`),
an invalid initial state, a scene listener over its IP limit, a ban found when a held admission is
released, and a handshake sent to a peer that is already authenticated or not awaiting
authentication record no outcome. They appear only in
`pulse_disconnects_total` or `pulse_messages_ignored_total`. So `attempt - accepted - sum of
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
| `held_packets_overflow` | A peer sent too much while its handshake awaited the replay journal. The peer is then disconnected with `input_rate_exceeded`. |

`pulse_messages_ignored_total{transport,reason}` counts messages from a connected peer that the
server dropped without a reply or a disconnect. `reason` is `unauthenticated`, `pending_disconnect`
(the peer is already being ended), `relay_not_enabled`, `not_pending_auth`, `already_authenticated`,
`wrong_channel`, `scene_content_rate`, `avatar_not_admitted`, `empty_message` or `input_rate`.
An input burst over budget counts as `input_rate` for each dropped packet. Sustained overflow
ends the connection and counts once under `pulse_disconnects_total{reason="input_rate_exceeded"}`.

`pulse_corrupted_packets_total{transport}` counts packets that failed to decode, malformed
WebTransport input (a stream frame over the message cap but within twice it, or a datagram too short
for its header) and ENet packets over 4096 bytes, whether or not they ended the connection. All of
these are charged to the corruption budget except an ENet packet over 8192 bytes, which ends the
connection at once. A WebTransport stream frame over twice the message cap ends the connection
without being counted here. With `PULSE_WT_MAX_MESSAGE_BYTES` at its 4096 default, a frame that
carries an application relay field (join, leave or send; fields 12 to 14) over 4096 bytes is an
over-cap frame like any other. Only when the cap is raised above 4096 does such a message reach
the server; it is then counted and ends the connection at once.

`pulse_webtransport_drops_total{kind}` counts what the WebTransport host dropped: `datagram_stale`,
`datagram_oversize`, `message_oversize`, and `refused_full`, a session refused because the host was
full, which also counts as `pulse_disconnects_total{reason="server_full"}`. These series are
recorded once per base tick.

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
| `input_rate_throttled_total` | `pulse_disconnects_total{reason="input_rate_exceeded"}` | replaced | |
| `discrete_event_throttled_total` | `pulse_disconnects_total{reason="discrete_event_rate_exceeded"}` | replaced | |
| `field_validation_failed_total` | `pulse_disconnects_total{reason=~"invalid_.*_field"}` | replaced | Matches the input, emote, teleport, handshake and scene-listener reasons. |
| `handshake_attempts_exceeded_total` | `pulse_handshakes_total{outcome="attempts_exceeded"}` | replaced | The peer is then disconnected with `auth_failed`; the outcome tells this cause apart from the others. |
| `corrupted_packet_total` | `pulse_corrupted_packets_total` | replaced | Per transport. Counts every packet charged to the corruption budget (a decode failure, a 4097 to 8192 byte ENet packet, a WebTransport frame that failed to decode) and every ENet packet over the receive limit, whether or not it ends the connection. |
| `unauth_messages_skipped_total` | `pulse_messages_ignored_total{reason="unauthenticated"}` | replaced | Per transport. The same family counts the other reasons a message is dropped. |
| `wt_datagrams_dropped_stale_total` | `pulse_webtransport_drops_total{kind="datagram_stale"}` | replaced | |
| `wt_datagrams_dropped_oversize_total` | `pulse_webtransport_drops_total{kind="datagram_oversize"}` | replaced | |
| (none) | `pulse_webtransport_drops_total{kind="message_oversize"}` and `{kind="refused_full"}` | new | |
| `scene_listener_connected`, `scene_listener_forbidden_messages_dropped_total`, `scene_listener_visible_subjects` | `pulse_scene_listener_connected`, `pulse_scene_listener_forbidden_messages_dropped_total`, `pulse_scene_listener_visible_subjects` | same meaning | Same names with the `pulse_` prefix. |
| `clusters`, `cluster_peers`, `cluster_size`, `cluster_size_max`, `cluster_passes_total`, `cluster_pass_duration_us_total`, `cluster_reassignments_total`, `cluster_takeovers_total` | `pulse_` plus the same name | same meaning | |
| `cluster_recovery_retained_wallets` | `pulse_recovery_wallets` | replaced | Renamed. |
| `cluster_recovery_pending_operations` | none | not carried | |
| `cluster_recovery_capacity_blocked` | none | not carried | `pulse_recovery_refused_total` counts the admissions refused for capacity. |
| `nats_published_total`, `nats_publish_failed_total`, `nats_dropped_total`, `nats_superseded_total`, `nats_reconnects_total`, `nats_connected` | `pulse_` plus the same name | same meaning | |
| `nats_assignment_requests_rejected_total` | none | not carried | |
| `nats_assignment_requests_throttled_total` | none | not carried | |
| `resync_seq_gap` | `pulse_resync_seq_gap` | same meaning | Same buckets. |

The C# server kept one counter per kind of refusal. Here each is a `reason` of
`pulse_disconnects_total`, which also counts the reasons the C# server had no counter for.
