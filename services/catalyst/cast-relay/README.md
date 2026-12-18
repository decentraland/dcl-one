# Public Cast relay

Each `catalyst serve` replica discovers active `cast-view:<access UUID>` audience rooms.
Gatekeeper verifies the stream and its viewers and starts one child for each eligible
broadcast it serves. Replicas observe the output participant's heartbeat and can replace
a stale publisher after 15 seconds. LiveKit allows only one publisher with that identity
in the room. A duplicate start may briefly interrupt playback.

## Configuration and operation

The APIs image supplies `CAST_RELAY_BIN`. For a local stack, build the binary below and
set `cast_relay_bin` in settings.json to the absolute path. An unconfigured node refuses
watcher tokens. `CAST_MAX_RELAYS` defaults to eight children per replica. Ensure that
the node can signal LiveKit and send and receive WebRTC media. Each five-second scan
checks up to eight new candidate rooms in rotation. Active relays renew independently.

The supervisor writes one JSON line to the child's stdin with the signaling URL, the
reader and publisher tokens, the source room, the place, the stream access ID and the
verified ingress identity. It sends `renew` lines while checks pass. The child exits on
EOF, termination, disconnection or 15 seconds without renewal. Tokens stay out of logs,
arguments and the environment. A failed launch or abnormal exit delays another attempt
on that replica by 30 seconds.

Monitor `dcl_cast_relays_active`, `dcl_cast_relay_spawns_total` and
`dcl_cast_relay_exits_total`. In staging, check OBS and browser playback, reconnects,
moderation and a public-to-private transition. Measure CPU, bandwidth and the cost of
five-second heartbeat updates to hidden viewers. Exercise LiveKit failover with
concurrent broadcasts and measure the effect of the retry delay. Follow the
[cutover procedure](../../../docs/adr/2026-12-18-cast-audience-isolation.md)
before declaring the rollout complete.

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
