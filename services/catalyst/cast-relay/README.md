# Public Cast relay

Each `catalyst serve` replica discovers active `cast-view:<access UUID>` audience rooms.
Gatekeeper verifies the stream and its viewers and starts one child for each eligible
broadcast it serves. Replicas observe the output participant's heartbeat and can replace
a stale publisher after 15 seconds. Each launch takes a per-room PostgreSQL advisory lock,
checks LiveKit for a fresh publisher again and holds the lock until LiveKit reports
the new publisher's unique launch ID. The supervisor stops the child if registration
takes longer than five seconds. Budget up to eight short-lived database connections
per replica outside the renewal pool.

## Configuration and operation

The APIs image supplies `CAST_RELAY_BIN`. For a local stack, build the binary below and
set `cast_relay_bin` in settings.json to the absolute path. An unconfigured node refuses
watcher tokens. `CAST_MAX_RELAYS` defaults to eight children per replica. Ensure that
the node can signal LiveKit and send and receive WebRTC media. Each five-second scan
checks up to eight candidate rooms. After the initial scan, new audiences keep
their place in a queue until checked or gone. Half the available probes serve
that queue and the rest rotate through the backlog. A single available probe
alternates between the two. Active relays renew independently.

The supervisor writes one JSON line to the child's stdin with the signaling URL, the
reader and publisher tokens, the source room, the place, the stream access ID and the
verified ingress identity. It sends `renew` lines while checks pass. The child exits on
EOF, termination, disconnection or 15 seconds without renewal. Tokens stay out of logs,
arguments and the environment. A failed launch, registration timeout or abnormal
exit delays another attempt on that replica by 30 seconds. The supervisor releases
the startup lock and capacity before waiting.

Monitor `dcl_cast_relays_active`, `dcl_cast_relay_spawns_total` and
`dcl_cast_relay_exits_total`. The `dcl_cast_relay_saturation_total` counter records scans that
find additional audience rooms while all local slots are occupied.
`dcl_cast_relay_probe_saturation_total` counts scans that defer candidates because
all startup probes are busy even though local relay capacity remains. Check capacity
across replicas since another node may already serve those rooms.

Check `dcl_cast_relay_track_failures_total` by operation when audio or video is
missing despite a healthy heartbeat. The supervisor counts subscription, track
creation, publication and write failures. It logs at most one warning per relay
every 30 seconds and discards unrecognized child output.

In staging, check OBS and browser playback, reconnects,
moderation and a public-to-private transition. Measure CPU, bandwidth and the cost of
five-second heartbeat updates to hidden viewers. Exercise LiveKit failover with
concurrent broadcasts and measure the effect of the retry delay. Follow the
[cutover procedure](../../../docs/adr/2026-12-18-cast-audience-isolation.md)
before declaring the rollout complete.

## Media limitations

The relay strips RTP header extensions because each connection negotiates them
independently. This also removes the dependency descriptor used for AV1 and VP9
scalable video coding (SVC). Layer selection and playback with these streams are
unverified. Use single-layer video when testing playback. A track failure ends
that publication while other tracks continue forwarding.

## Local verification

Start an isolated development server in one terminal.

```sh
livekit-server --dev --bind 127.0.0.1 --node-ip 127.0.0.1 --port 17880
```

In this directory, run the following in a second terminal.

```sh
go build -o /tmp/cast-relay .
TEST_RELAY_BIN=/tmp/cast-relay go test -count=1 ./...
```

The test uses synthetic Opus and VP8 packets. It checks streamer selection, player
exclusion, presentation mute and unmute, blocked viewer data, departed tracks and
shutdown. It does not validate playback quality in a browser.

## Draining legacy viewers

Stop legacy token issuance on every replica first. Use an authorized terminal with
the intended project's LiveKit credentials supplied through the environment. The
following read-only inventory uses the `livekit-cli` v1.5.2 command names.

```sh
livekit-cli list-rooms
```

For each verified scene room (`scene:`, `w1:` or legacy `world-scene-room-`), set
`ROOM` to the exact room name and inspect the participants.

```sh
livekit-cli list-participants --room "$ROOM"
```

Exclude all `cast-view:` rooms. Review each legacy `watch:` identity before setting
`VIEWER` to its exact value. The following separate command disconnects one viewer.
Never delete the scene room. Keep inventory and credentials out of shared logs.

```sh
case "$ROOM" in
  scene:*|w1:*|world-scene-room-*)
    case "$VIEWER" in
      watch:?*) livekit-cli remove-participant --room "$ROOM" --identity "$VIEWER" ;;
    esac ;;
esac
```

Repeat the inventory after the last old token expires. Treat failed queries or
removals as incomplete and retry them before declaring the cutover complete.
