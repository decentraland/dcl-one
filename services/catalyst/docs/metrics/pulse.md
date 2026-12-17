# Pulse metrics

Pulse serves its series at `GET /metrics` on the address in `PULSE_METRICS_BIND` (default
`127.0.0.1:5005`). Prometheus scrapes it as the `catalyst-pulse` job, one target per Pulse process.

The C# server exported its series with a `dcl_pulse_` prefix. Every series here starts with
`pulse_`: a query that selected `dcl_pulse_<name>` selects `pulse_<name>`, unless the table below
says otherwise. Every labelled series renders at 0 from process start, so a rate or a ratio reads
`0`, not `no data`, before its first event. Labels come from closed sets; no series carries a peer,
wallet, address, room or realm.

## Connections and disconnects

`pulse_disconnects_total{reason}` counts each connection the server chose to end or refuse, once,
when it first decided to. `reason` is the disconnect code the client receives, one of:
`graceful`, `auth_timeout`, `auth_failed`, `duplicate_session`, `banned`, `server_full`,
`pre_auth_ip_limit_exhausted`, `pre_auth_budget_exhausted`, `input_rate_exceeded`,
`discrete_event_rate_exceeded`, `invalid_input_field`, `invalid_emote_field`,
`invalid_teleport_field`, `handshake_replay_rejected`, `invalid_handshake_field`,
`packet_corrupted`, `ip_connection_limit_exceeded`, `scene_listener_ip_limit_exceeded`,
`invalid_scene_listener_field`, `scene_listener_grant_rejected`.

A server shutdown closes its connections without counting them, and a connection the client or
the transport ended counts as closed but not as a disconnect. A refusal at connect time counts as a
disconnect for a connection that was never opened, so compare closes with disconnects only for the
reasons that end an admitted connection (everything but the pre-auth, IP limit and `server_full`
refusals).

| Series | Type and labels | Notes |
|---|---|---|
| `pulse_disconnects_total` | counter `reason` | As above. |
| `pulse_connections_opened_total` | counter `transport` = `enet`, `webtransport` | A connection admitted to the server. |
| `pulse_connections_closed_total` | counter `transport` | An admitted connection released. |
| `pulse_connections` | gauge `transport` | Opened minus closed, set once per base tick. |

## Legacy series

| Legacy series | dcl-one series | Status | Notes |
|---|---|---|---|
| `active_peers` | `pulse_connections` | replaced | Per transport; sum over `transport` for the old total. |
| `peers_connected_total` | `pulse_connections_opened_total` | replaced | Per transport. |
| `peers_disconnected_total` | `pulse_connections_closed_total` | replaced | Counts every release, the server's choice or not. |
| `pre_auth_ip_limit_refused_total` | `pulse_disconnects_total{reason="pre_auth_ip_limit_exhausted"}` | replaced | |
| `pre_auth_refused_total` | `pulse_disconnects_total{reason="pre_auth_budget_exhausted"}` | replaced | |
| `pre_auth_in_flight` | `pulse_pending_auth_connections` | same meaning | |
| `ip_limit_refused_total{class}` | `pulse_disconnects_total{reason="ip_connection_limit_exceeded"}` and `{reason="scene_listener_ip_limit_exceeded"}` | replaced | One reason for each class. |
| `banned_refused_total` | `pulse_disconnects_total{reason="banned"}` | replaced | Also counts a connected wallet banned later. |
| `handshake_replay_rejected_total` | `pulse_disconnects_total{reason="handshake_replay_rejected"}` | replaced | |
| `input_rate_throttled_total` | `pulse_disconnects_total{reason="input_rate_exceeded"}` | replaced | |
| `discrete_event_throttled_total` | `pulse_disconnects_total{reason="discrete_event_rate_exceeded"}` | replaced | |
| `field_validation_failed_total` | `pulse_disconnects_total{reason=~"invalid_.*_field"}` | replaced | Matches the input, emote, teleport, handshake and scene-listener reasons. |
| `handshake_attempts_exceeded_total` | `pulse_handshakes_total` | same meaning | An outcome of the existing handshake series. |
| Scene-listener families | `pulse_scene_listener_*` | same meaning | Same names with the `pulse_` prefix. |
| Cluster families | `pulse_cluster_*`, `pulse_clusters` | same meaning | Same names with the `pulse_` prefix. |
| NATS families | `pulse_nats_*` | same meaning | Same names with the `pulse_` prefix. |
| `resync_seq_gap` | `pulse_resync_seq_gap` | same meaning | Same buckets. |

Disconnects now carry a reason the C# series lacked: one family, split by `reason`, replaces the
separate refusal counters.
