# comms-e2e

End-to-end scenarios against a running comms stack: the archipelago connector, the comms
gatekeeper, LiveKit and Pulse. A scenario scripts a situation, states what must hold, and fails
with a timeline of what every actor sent and saw when it does not.

It exists because the bugs this stack has had were rarely about load. They needed two to twenty
actors with exact timing: the same wallet connecting twice, a reconnect racing a stale socket, a
link that stalls for two seconds. Unit tests and code review did not reproduce them; a person
running two clients did.

## Parts

| Part | What it is |
|---|---|
| Protocol bots (`pulse`, `archipelago`, `gatekeeper`, `livekit`) | Thin clients. They sign, connect and send whatever a scenario tells them to, valid or not, and keep a view of what the server told them. They have no policy of their own: no reconnect, no pacing, no backoff. |
| Fault link (`fault`) | A relay a client dials instead of the stack. A scenario can stall, drop, delay, reorder or duplicate either direction, give it a path with a delay, jitter that never reorders and loss (`Link`), queue what arrives and let it go together (`Queue`), give it the conditions of a real network (`Path`, see [Networks](#networks)) and hold that path on command (`hold`), half-open or cut the flows that exist, orphan TCP connections (closed towards the client, left open towards the stack) and close a UDP port so it answers "unreachable". A UDP link notes every datagram it receives, in time order, before its fault acts: its time, its size and what the fault did with it, or that the relay dropped it first (a closed port, a half-open or cut flow), as lost (`history`, `windows`, `cadence`). What a queue kept for a flow half-opened or cut before the queue ended is lost with that flow. |
| Cases (`cases`) | Reads the shared case file: networks, movement scripts and references by name. |
| Explorer actor (`explorer`) | The real headless explorer as a child process, behind fault links, driven through its loopback console. Bots observe it in protocol scenarios; the replication benchmarks and `replication` pair two. |
| Oracles (`oracle`, `livekit::RoomService`) | The servers' own word: Prometheus metrics, the statistics routes, LiveKit's room service. |
| Engine (`engine`) | Runs scenarios, repeats races with seeds, waits on conditions with deadlines, and reports. |

Expected limits, disconnect codes and the parcel grid come from the server crate's own constants
(`catalyst-comms`), so an expectation and the server it checks cannot drift apart.

## Running

```
comms-e2e doctor --stack-file <file>
comms-e2e list [--tag pulse]
comms-e2e run <scenario | --tag <tag> | --all> --stack-file <file>
              [--repeat <n>] [--seed <n>] [--strict] [--transport enet|webtransport]
              [--report <file.json>] [--report-hosts] [--work-dir <directory>]
              [--allow-host <host>] [--allow-hostile-host <host>]
              [--deadline <seconds>] [--timeline <n>] [--one-source-address]
comms-e2e console --stack-file <file> [--allow-host <host>] "/world_state" "/pulse_state"
comms-e2e address --key-env <VARIABLE>
```

- `doctor` dials every address the stack file names once (an HTTP address counts as there
  only if it answers 2xx), and checks the files and the
  environment variables it names (set or not set, never the value). Run it first: what the file
  names and is not there is `FAILED` and the exit code is 1; what the file leaves out is `absent`
  and only skips the scenarios that need it.
- The exit code is 0 only if nothing failed. `--strict` also fails the run on a skipped scenario.
- A failure prints the first expectation that did not hold, the seed that replays it
  (`--seed`), and the end of the timeline. `--report` writes every timeline in full.
- A scenario whose prerequisite the stack file lacks is **skipped** with the reason. It is never
  counted as passed.
- `--repeat` takes 1 to 100.
- Every scenario runs against loopback (a loopback address or the name `localhost`; any other
  name, one under `.localhost` included, is not loopback). A stack file that names any other
  host, a private or link-local address included, runs no
  scenario unless `--allow-host <host>` names each such host; a refused scenario fails before
  its first packet. Hostile scenarios (floods, malformed frames, bans, a restart of a process of
  the stack) need the host named with `--allow-hostile-host <host>` as well: `--allow-host`
  alone does not admit them. These flags prevent accidents and are not access control: a
  deployment is protected by the servers' own limits. `doctor` is not a scenario and dials any
  host.
- The report, printed or written with `--report`, names the loopback hosts of the stack file and
  counts the others; `--report-hosts` names them all.
- `console` starts one explorer behind the fault links and runs console commands in it: the way
  to see what a build answers before writing a scenario. It passes the same host guard as an
  ordinary scenario, so a stack that is not on loopback needs `--allow-host`.
- `run` and `console` keep their files (explorer logs) in a directory made new for each run,
  readable by the user alone where the platform has such modes: in the system's temporary
  directory, or in the `--work-dir` given.
- One repeat may take `--deadline` seconds (300 unless given). A failure shows the last
  `--timeline` entries (40 unless given).
- The explorer fronts are fixed ports, so one machine runs one explorer scenario or `console` at
  a time.

The tool does not start the stack. It dials one that is already up.

**Source addresses.** The servers count several budgets by source address: Pulse remembers 256
handshakes per address against replays, and admits 32 connections per address before
authentication. A run makes hundreds of handshakes from one machine. So against a loopback
stack, each scenario and repeat dials from an address of its own in `127.0.0.0/8`, which every
bot of that scenario shares; "many actors on one address" still means what it says inside a
scenario. `--one-source-address` turns this off. It is off by itself on macOS, where loopback is
one address, against a stack that is not on loopback, and for WebTransport without a pinned
certificate hash. The explorer always dials from the ordinary address.

**Transports.** `--transport webtransport` runs the Pulse scenarios again over WebTransport. The
expectations are the same on both: the same limits, the same disconnect codes. A server ends a
WebTransport session as it ends an ENet one: a frame over twice the message cap ends it with 16,
and a silent session stays open until the authentication timeout ends it with 2. Against a
server built before that change, `pulse-refusal-codes` and `pulse-auth-timeout` fail over
WebTransport. One thing a scenario does differently: QUIC ends a session nobody sends on for 30
seconds, so during a stall longer than that a quiet observer repeats its position
(`pulse-stall-and-resume`), which keeps the session open whether or not the server pings it. A
session the server ends without a Pulse disconnect code reaching the client fails the scenario
that expected the code, on either transport.

## The stack file

```toml
api = "http://127.0.0.1:5210"              # archipelago /ws, the gatekeeper, the statistics routes
pulse_enet = "127.0.0.1:5217"
pulse_metrics = "http://127.0.0.1:5217/metrics"
serve_metrics = "http://127.0.0.1:5211/metrics"
moderator_token_env = "CE2E_MODERATOR_TOKEN"       # the name of a variable, never the token
statistics_bus_env = "CE2E_STATISTICS_BUS"         # a variable holding the broker address the servers publish statistics on (read by the scenarios whose bots stand in a realm of their own)
scene_listener_key_env = "CE2E_LISTENER_KEY"       # the wallet Pulse admits as a scene listener
restart_command = ["restart-the-api-process"]      # for stationary-credentials
pulse_restart_command = ["restart-pulse"]          # for pulse-graceful-stop

[pulse_webtransport]
url = "https://127.0.0.1:5212/"
certificate_hash = "<hex SHA-256 of the server certificate>"

[livekit]
url = "http://127.0.0.1:5214"
key_env = "CE2E_LIVEKIT_KEY"
secret_env = "CE2E_LIVEKIT_SECRET"
client = "<path>/harness-util"             # the LiveKit client, see below
# without room-service keys, no [livekit] section: livekit_client = "<path>/harness-util" at
# the top of the file

[explorer]
binary = "<path>/headless"
arguments = ["--base-domain", "example.invalid"]
api_front = "127.0.0.1:6210"
pulse_front = "127.0.0.1:6217"
livekit_signal = { front = "127.0.0.1:6214", real = "127.0.0.1:5214" }

[limits]            # only what the servers run with other than their defaults,
                    # for example ban_sweep_interval_ms = 60000
[grid]
```

Only `pulse_enet` is required: with nothing else the Pulse scenarios run and the rest are
skipped. Secrets are read from the environment variables the file names; the file holds none.

**Fronts.** The explorer must dial the fault links, not the stack. So the stack is configured to
advertise the front addresses (the realm's archipelago adapter, the LiveKit URL in connection
strings), and the explorer is started with the fronts as its realm, gatekeeper and Pulse server.
The tool relays each front to the address behind it for as long as a scenario runs. Bots dial
the real addresses.

**The LiveKit client** is the explorer workspace's `harness-util join`
(`rendering/bevy-explorer/source/local-harness/presence/harness-util`), run as a child process.
The LiveKit SDK brings libwebrtc, which stays out of this workspace. The stack file names it with
`client` under `[livekit]` or, for a stack without room-service keys, with `livekit_client`;
`[livekit] client` wins when both are there.

**Tokens** go over TLS (`https`, `wss`) to any host and over a plain scheme only to loopback:
the moderator token, the LiveKit room-service token and a join connection string the tool mints
itself. Neither the gatekeeper client nor the room-service client follows a redirect.

## Scenarios

`comms-e2e list` prints them with what each guards. The groups:

| Group | Scenarios, each with its other tags | Need |
|---|---|---|
| `pulse` | `pulse-smoke` (`smoke`), `pulse-refusal-codes` (`refusals`), `pulse-auth-timeout` (`refusals`, `slow`), `pulse-rate-limits` (`limits`), `pulse-same-wallet-race` (`races`), `pulse-handshake-swarm` (`limits`, `swarm`), `pulse-churn` (`churn`), `pulse-realm-round-trip` (`realms`), `pulse-emote-lifecycle` (`emotes`), `pulse-resync-requests` (`resync`), `pulse-stall-and-resume` (`faults`, `slow`), `pulse-scene-listener` (`listeners`), `pulse-handshake-clock` (`refusals`, `probe`: fails unless a handshake signed at this machine's now gets in; measures how far the server's clock is behind or ahead, read across its 60 s window), `pulse-crowd` (`crowd`), `crowd-visit` (`crowd`, `visit`), `pulse-webtransport-bursts` (`webtransport`, `slow`), `pulse-silent-peer`, `pulse-silent-peer-120ms-round-trip`, `pulse-silent-peer-300ms-round-trip` (`faults`, `timeouts`, `slow`), `pulse-graceful-stop` (`restart`) | Pulse. All but the last five run on either transport (`--transport`): `pulse-webtransport-bursts` runs on WebTransport, the ENet peer scenarios on ENet. `crowd-visit` also needs a visit plan and the API (the realm description), see below; `pulse-graceful-stop` needs `pulse_restart_command`. |
| `connections` | `connect-full-stack` (`connect`), `second-device-takeover` (`session`, `races`: Pulse ends the older device; the archipelago keeps one socket per session key and leaves the older socket open), `stale-socket-reconnect` (`session`, `faults`), `assignment-order` (`assignment`, `races`), `mints-under-churn` (`gatekeeper`, `races`), `ban-eviction` (`moderation`, `slow`), `stationary-credentials` (`restart`, `slow`), `livekit-same-identity` (`livekit`), `crowd-discovery` (`crowd`) | The API; LiveKit for the room joins, which are left out, with a note, without a LiveKit client |
| `explorer` | `explorer-uplink-stall` (`battle`, `faults`), `explorer-out-of-grid` (`battle`), `explorer-past-the-east-edge` (`battle`), `explorer-sleep-wake` (`battle`, `faults`), `explorer-port-unreachable` (`battle`, `faults`), `explorer-two-devices` (`races`), `explorer-resync` (`faults`). Probes: `explorer-replaced-by-another-device`, `explorer-replaces-another-device` (`probe`, `races`), `explorer-long-uplink-stall`, `explorer-reconnect-outside-grid` (`probe`, `faults`). The uplink over a slow path: `explorer-uplink-cadence` (`uplink`), `explorer-walk-800ms-round-trip`, `explorer-walk-1200ms-round-trip`, `explorer-walk-lossy-link`, `explorer-queued-stall-1200ms-round-trip`, `explorer-queued-stall-2000ms-round-trip` (`uplink`, `faults`). By name only: `explorer-replication-clean`, `explorer-replication-100ms-jitter`, `explorer-replication-150ms-jitter` | The API and a headless explorer build |

**Crowds.** `pulse-crowd` and `crowd-discovery` put 20 players in one place at once. Their size
comes from `CE2E_CROWD_PLAYERS` (2 to 100), and `CE2E_CROWD_ROOM_PLAYERS` says how many of
`crowd-discovery`'s players join the island's LiveKit room (all unless it says fewer, `0` for
none). The two are read only when a crowd scenario is selected. With no LiveKit client in the
stack file, `crowd-discovery` leaves the room step out with a note while
`CE2E_CROWD_ROOM_PLAYERS` is unset, and fails when it asks for players in the room. In both
scenarios the 20 s each player has to see every other count from when the whole crowd has entered
Pulse. Every player dials from one address at the same moment, so a crowd larger than a correct
server admits from one address is refused before the first packet, naming the limit: Pulse's
`limits.max_concurrent_pre_auth_per_ip` for both, and the archipelago's
`limits.max_sockets_per_ip` for `crowd-discovery`. `crowd-discovery` checks an island's peer
list only when the connector sends one, and its report says whether it did
(`island_peers_sent`).

**Visits.** `crowd-visit` is the one scenario that goes where real clients are, so a person can
watch a crowd arrive in a client and the report shows which clients the crowd met. It runs only
when the run names it (`comms-e2e run crowd-visit`) and a place: `--all` and `--tag` do not
select it, and the run says that it left it out; named without a place it is skipped. Its variables
are read only when the run names it; its crowd is the crowd scenarios' (`CE2E_CROWD_PLAYERS`, at most 30 here):

| Variable | What it says |
|---|---|
| `CE2E_VISIT_REALM` | The realm name exactly as the clients there send it to Pulse: a realm's `/about` `configurations.realmName` |
| `CE2E_VISIT_PARCEL` | The parcel, `x,y`, the crowd stands around (on a grid 2 m apart, at most 30 players) |
| `CE2E_VISIT_SECONDS` | How long it stays, walking back and forth, before it leaves (120 unless given, 1 to 900). The stay and 90 s for profiles, entering and leaving must fit in `--deadline`, or the visit is refused before anyone enters. A setup that takes longer shortens the stay, so the crowd leaves 15 s before the deadline; the report notes by how much (`stay_cut_short_by_ms`) |
| `CE2E_VISIT_EXPECT` | Wallets, comma-separated, every player must catch a Pulse join event of |
| `CE2E_VISIT_LABEL` | The crowd's label (`ce2e-visit` unless given; 1 to 32 lowercase letters, digits and dashes): its wallets come from it |

The report notes every join event each player caught (`visitor_joins_by_player` for wallets
outside the crowd, `crowd_join_events_caught_by_player` for the crowd itself), for each expected
wallet how many players caught it (`expected_caught_by`), the crowd's wallets by player
(`crowd_wallets`) and samples of what each player held while it stayed (`held_samples`).

**Profiles.** A client draws another player only once it has that player's profile, which it
reads from a catalyst's lambdas. So before the crowd enters, each player makes sure the realm
serves a profile for its wallet: it reads the realm description (`<api>/about`) for the content
server (`content.publicUrl`) and the lambdas (`lambdas.publicUrl`), asks the lambdas for the
wallet's profile, and deploys one to `POST <content.publicUrl>/entities` unless they serve
exactly the profile it would deploy: the same name and every other field it sets, and no field it
does not set (the lambdas' own `userId`, `ethAddress` and snapshots aside), numbers compared by
value, so `1` and `1.0` are the same. A profile deployed over
another one is stamped after it, since the content server keeps the newer of the two. The
deployment is the one the explorer makes for its own profile: an entity
file with no files attached, named by its CIDv1 and signed by the wallet. The profile is named
`ce2e-visit-NN` (`NN` the player's index), claims no name, wears base avatars only, its body shape
and colours varied by index, and has no snapshots. Each player then announces that profile's
version: in its handshake and in a profile announcement before it enters the realm, so every join
event Pulse sends of it carries the version, which the scenario checks. Other scenarios announce
no profile.

- A player's wallet comes from the crowd label and its index, not from the run: every visit under
  one label is the same crowd, and its profiles are deployed once however many visits are made.
  Two visits at the same time need different labels: under one label they are the same wallets
  and sessions twice, and each ends the other's players.
- Deploying writes to a server. Only `crowd-visit` does it, after the host guard has admitted the
  run, and the content server and the lambdas the realm description names must pass the same
  guard: loopback, or a host `--allow-host` names. A refused deployment fails the visit before
  anyone enters; a 429 or 503 that says when to come back (`Retry-After`, up to 60 s) is sent once
  more. The report notes `profiles_deployed` (of them `profiles_replaced`, deployed over another
  profile served for the wallet), `profiles_already_served` and
  `profiles_sent_again_after_retry_after`, a failed visit included, and, after a deployment, how
  many the lambdas served before the crowd entered (`profiles_served_before_entering`, waited for
  up to 30 s).
- What a visit leaves behind on a deployment: one profile entity per wallet of each label used,
  `ce2e-visit-00` to `ce2e-visit-NN`, in the content server's history and active entities, served
  by its lambdas to anyone who asks. A content server deletes no entity; a later deployment for the
  same wallet replaces the active profile, and only a deployment's own operators can remove it.
  The wallets' keys derive from the label and are not secret: anyone can deploy for them, and the
  next visit deploys its own profile over whatever else it finds served.

Races repeat by default and take their order and gaps from the seed, so a failure replays.

**ENet peers.** Four scenarios check how Pulse lets go of its ENet peers, from what the clients
saw. `pulse-graceful-stop` connects three peers that sign in and one that does not, then runs the
stack file's `pulse_restart_command`, which stops Pulse as a deployment does (SIGTERM, or Ctrl+C
to its console on Windows), starts it again and returns once it listens. Each of the four must
receive a disconnect with `Graceful` (1) before the command returns; the report notes each
peer's code and time (`stop`) and how long the command took (`restart_command_ms`), and the
scenario then waits for Pulse to accept a handshake again. It is hostile: it stops a process of
the stack. The command has 180 s to return, and the scenario refuses to start when the run's
`--deadline` leaves less than 295 s for it, and looks once more right before the command starts:
a command cut short between its stop and its start leaves Pulse down for the rest of the run,
and ending it reaches only the process the scenario started, not what that process started.
A command that fails or does not return is reported as the command's failure, and the stop is not
judged. The command must also reach Pulse within the 30 s Pulse keeps a connection that has not
signed in, or the peer that never signs in is gone before the stop. The `pulse-silent-peer`
scenarios put a peer behind a fault link, let ENet
measure the path's round trip for 5 s, then drop everything
on the link both ways: an observer must see the peer leave within 8 s (ENet's 5 s bound, plus the
ping that starts the count, the retransmission timer the bound is checked on and a tick), and
then the same for a second peer, which must take the slot the first left (the observer knows a
peer's slot as its subject id). The round trip is in the name (none on plain loopback) and in
the report (`round_trip_ms`, `first-use_dropped_after_ms`, `recycled-slot_dropped_after_ms`). It
matters: ENet ends a silent peer once a retransmission has been sent six times and the lower
bound has passed, or once the upper bound has passed, and each retransmission waits twice as
long as the one before, starting from about the round trip. On a path with a round trip near
zero the six sends are over long before 5 s, so a server whose upper bound is 30 s also ends the
peer at about 5 s, and only a path with a longer round trip tells the two bounds apart.

The `uplink` scenarios walk the explorer back and forth and read its movement from the Pulse
link's history, not from the explorer: datagrams of 20 bytes or more are messages (movement while
it walks), smaller ones the transport's own. A gap longer than one and a half beats of the
measured walk (and 180 ms) is a silence, counted between two of them and from the start of a walk
leg to its first and from its last to the leg's end, so movement that stops shows. A regular
slower beat is no silence: on a long round trip the explorer spaces its movement out on purpose,
at most 8 inputs in a round trip and 600 ms. So a walk must also keep half the rate that spacing
allows (or half the plain-link rate, where that is lower): 2.9 a second at 800 ms, 2.2 at 1.2 s,
4 on the lossy path, where one movement a round trip is 1.25, 0.83 and about 3.3. A queued stall
walks on when the observer sees new movement after the released burst has landed, and the uplink
after the landing keeps that rate. Each scenario walks on the plain link first, as its own
control, and samples `/pulse_state` while it walks, so a report puts each silence beside what the
explorer said its uplink gate did. The measure cannot tell movement from another message of the
same size, nor a silence a long frame made from one the gate made: the readout says which.
`explorer-uplink-cadence` checks the measure itself, walking and then standing still once the last
leg has ended.

## Live replication

`comms-e2e replication` records two live clients on a private stack: one moves by a script, the
other watches, and a fault link in front of each plays the networks of the shared case file. Two
Chrome windows over WebTransport are the reference; two headless explorers over ENet compare builds
with each other only. Each load leaves both recordings, `meta.json` and a journal of every
datagram that crossed each link. See [the runbook](REPLICATION_BENCHMARK.md).

### Live movement and bandwidth

The two-client benchmark scenarios below stay beside `replication` until it can run from `main`
(it needs the explorer's `/live_record` and the shared case file with `after_hold_ms` and
`tap_ms`); then they and the `replication_stack` fixture go.

The two-client benchmark scenarios measure rendered movement against the sender's own path and
record client-facing Pulse bandwidth over ENet. They run only when named, so ordinary test suites
keep their existing duration.

- `explorer-replication-clean` uses a clean link.
- `explorer-replication-100ms-jitter` applies 100 ± 20 ms of sender uplink delay.
- `explorer-replication-150ms-jitter` applies 150 ± 30 ms of sender uplink delay.

Each scenario starts two headless clients with a fresh profile, puts them in the same private realm,
walks eight 24 m legs at 6 m/s and measures five seconds of idle traffic. The seed determines a
uniform bounded non-reordering delay on the sender's uplink. The downlink is clean. The report note
`replication` contains P50/P95/P99 velocity-change error and position error, fitted lag, sample
counts and rates, and per-client/direction UDP and IP bytes and bitrates for both phases.
The scenario also writes `replication-trace.json` and a redacted `replication-console.json` to the repeat's work directory.

See [their runbook](REPLICATION_SCENARIOS.md) for a small local fixture,
stack file, A/B commands and report comparison. Use repeat runs to measure variability before drawing
a conclusion from individual percentiles.

### What the explorer answers

The explorer's console is the scenarios' and `replication`'s view into the client. These are the
commands they use and the shape of each answer:

| Command | Answer |
|---|---|
| `/world_state` | JSON: `inWorld`, `address`, `realmName`, `position` (`[x, y, z]`), `outOfWorld`, `arrivals` |
| `/pulse_state` | JSON: `state` (`authenticated`, `connecting`, `waiting`, `terminal disconnect`, …), `resyncs`, traffic per second, and `uplink`: `stalled`, `held` (teleport, emote, input), `unacknowledgedReliable`, `probes` |
| `/connectivity_state` | JSON: `rooms`, each with a `scope` (`realm`, `scene`, `private_chat`, `pulse`) and a `state` (`connected`, `connecting`, `not_connected`, `identity_conflict`, …) |
| `/transport_state` | JSON: `total` and `transports`, each with a `type` (`Pulse`, `Archipelago`) and its `players`, and `withoutSceneSlot`, the players no scene sees because every scene slot is taken |
| `/move_player_to x y z [seconds]` | Text. Moves the player at once, which Pulse sees as a teleport, or over the seconds given, which it sees as movement. Preview mode only, so the scenarios that move the player start the explorer with `--preview`. |
| `/connected_players`, `/get_user_data` | Text |
| `/player_position` | World coordinates as `(x, y, z)` text |
| `/movement_profile <wallet>`, `/foreign_movement` | Select a remote subject, then read `count`, `wallet`, rendered `position` in Bevy coordinates (negate Z for world coordinates), `timestamp`, `age`, `timeline.lead_ms` (null until the subject plays) and `timeline.drawn_secs`, the engine's real time of the frame that drew `position`. `replication` reads only `wallet` and whether there is a `position`; the `explorer-replication-*` scenarios read all of them |
| `/live_record start [wallet]`, `drain [--max-lines n]`, `stop` | `replication`: JSON Lines (`header`; a frame's `t`, `dt`, `wz`, `player.pos` and `ghost.pos`, `ghost` absent while the other player is not drawn; `footer` with `frames` and `dropped`), drained until a reply is not full, and after `stop` until one is empty. Preview mode only. |
| `/session_graphics fps <n>`, `/teleport x y --wait`, `/changerealm <realm>`, `/current_scene_state` | `replication` on the web: the frame rate, and the way to the scene (`tick` over 0 once it runs) |
| `/pulse_connection disconnect\|connect` | `replication` on the web: ends the Pulse session and begins a new one, before every case. Not in the headless explorer. |
| `/room_diagnostics island\|scene`, `/room_connection island\|scene connect\|disconnect` | `replication` on the web: JSON with `room.state` (`connected`), and leaving and joining that LiveKit room. The observer keeps drawing a player it shares a room with. |
| `/hud_wait`, `/hud_click`, `/press_key <code> --state down\|up` | `replication` on the web: the start page's buttons `Advanced`, `Continue anyway` and `Play as guest`, and the script's keys; a reply that says `synthetic` was no real input and fails the load |

A player in the headless explorer cannot play an emote from the console, so the emote limits are
tested at the wire by `pulse-refusal-codes`, not through the explorer.

### What the LiveKit client says

`harness-util join` takes line commands on standard input and prints one JSON object per line,
each with an `event`. `src/livekit.rs` folds them into `LiveKitView`; `cargo test -p
catalyst-comms-e2e` covers that parser.

| Command | What the client does |
|---|---|
| `status` | Prints a `status` event: `state` and `participants`, each with its `tracks` |
| `publish <JSON object>` | Sends an rfc4 `Packet.scene_driven_animation` to the whole room, as the explorer sends a scene-driven animation: lossy unless `"reliable": true`. The object holds `SceneDrivenAnimation` fields under their protocol names (`scene_hash`, `content_hash`, `speed`, `playback_time`, `transition_seconds`, `loop`, `sound_content_hashes`, `origin_address`, `idle`, `tilt_pitch`, `tilt_roll`, `sequence`); unset fields stay off the wire. Without `sequence` the packet takes the one after the last sent; without `origin_address`, the client's identity (`null` leaves it out). An empty `scene_hash` clears the animation. The explorer takes a packet only when its `sequence` is above the last one it took from that player, and keeps one hash pair per player, chosen by `scene_hash`: an empty `scene_hash`, or an `origin_address` other than the sender's, stops the animation and forgets the pair; a `scene_hash` with a `content_hash` stores that pair; a `scene_hash` without a `content_hash` stops the animation but keeps the pair; no `scene_hash` replays the kept pair and ignores the packet's `content_hash`. It plays only a packet with `speed` and a pair; any other packet it takes stops the animation. Each packet is sent from its own task, so packets published back to back can reach the wire, and print `published`, in either order, and the explorer drops a lower `sequence` that arrives after a higher one: a scenario that needs them in order waits for each `published` before sending the next. An unknown field or a wrong type is an `error` event and sends nothing. `LiveKitJoin::publish` writes it. |
| `leave`, or the end of input | Waits up to 2 s for the publishes still in flight to print `published` or `error` (one still pending then gets no answer), leaves the room and exits with code 0 |

| Event | Fields |
|---|---|
| `connected` | `room`, `identity`, `sid`, `room_sid` |
| `participant_connected`, `participant_disconnected` | `identity`, `sid` |
| `track_published`, `track_unpublished`, `track_subscribed` | `identity`, `sid`, `kind`, `source` |
| `connection_state` | `state` |
| `reconnecting`, `reconnected` | none |
| `published` | `wall_ms` (when the client's send returned, which waits while the room reconnects; the client keeps answering commands and printing events meanwhile, and answers a failed send with an `error` event instead), `message`, `sequence`, `kind` (`lossy`, `reliable`), `bytes` |
| `data` | A data packet received: `wall_ms` (when the client handled it, below), `identity` (sender, or null), `topic`, `kind`, `bytes`, `message` (the rfc4 message it decodes to, such as `scene_driven_animation` or `position`; null when it is not an rfc4 packet) and, for a scene-driven animation, `scene_driven_animation` with the fields that are set. `LiveKitView.data` keeps only scene-driven animations |
| `disconnected` | `reason` |
| `error` | `message` |

`wall_ms` is milliseconds since the Unix epoch, to the microsecond, so the times of processes on
one machine line up. The client stamps a `data` event when it handles the event, not when the
packet arrives, so the stamp can trail the arrival. A `join` under a Pulse bot's wallet can play that player's scene-driven
animation with any offset from the bot's Pulse messages. The explorer takes the animation only
when `origin_address` matches the sender and `sequence` is above the last one it took from that
player. After `u32::MAX` the client's sequence wraps to 0, as the explorer's does, and receivers
then drop later packets, because they accept only a strictly greater sequence. A packet whose
`origin_address` is wrong still uses up its sequence on receivers, because the explorer records
the sequence before it checks the origin.

## Writing a scenario

A scenario is an async function and a `static Scenario` naming it, its tags, what it needs and
the problems it guards. Three rules keep scenarios worth having:

- **Wait on what was observed, with a deadline.** `expect_or`, `expect_async`, `holds_for`.
  No sleeps, except the length of a fault a scenario states. A probe that answers
  `Err("fatal: …")` ends the wait at once: use `bot.alive()?` so a dead connection fails the
  scenario with its code, not at a deadline.
- **Assert on views, not on what a bot assumes.** `PulseView`, `ArchipelagoView`,
  `LiveKitView` hold what the servers said.
- **Say what broke.** The expectation text is the first line of a failure.

The crate's own tests need no stack: they start a Pulse server in the test process
(`tests/support`) and run the Pulse scenarios, the bots and the fault link against it.

## Networks

`Fault::Path` takes a `LinkProfile`: the conditions of one direction, with the names and meanings
of a hop in the shared case file (`local-harness/replication/cases.json` in the explorer's
workspace). `Cases::load` reads that file from a path it is given, and `Cases::case` finds a case
by name. An unknown field, an unknown case and conditions that mean nothing are errors that say
what is wrong.

| Field | What it does |
|---|---|
| `delay_ms`, `jitter_ms` | Each packet's delay, off by the jitter. |
| `jitter` | `uniform` (the default): up to `jitter_ms` either way, and packets overtake each other. `fifo`: the same draw, and none overtakes. `nr`: a Gaussian of that standard deviation cut at three, and none overtakes. |
| `loss_pct`, `burst` | The share lost, and the mean number of packets a loss lasts (Gilbert-Elliott). |
| `reorder_pct`, `reorder_ms` | The share held back that much longer, so later packets overtake them. |
| `duplicate_pct` | The share that crosses twice, each copy with a delay of its own. |
| `tail` | `pct` of the packets take a further exponential delay of `mean_ms`, cut at `max_ms`. |
| `stall` | The path is blocked for `ms`, first at `at_ms` (without it, at a drawn point of the first period), again every `every_ms` give or take `spread_ms`, for up to a day or 144,000 stalls after the profile is set. |
| `rate_kbps`, `queue_ms` | A bottleneck that passes packets one after another at this rate, IP and UDP headers counted. A packet that would wait longer than `queue_ms` for it is lost. |

A stall and a `hold` lose nothing. A packet sent meanwhile, or still waiting for the bottleneck,
sets out as the block ends and takes its delay. A stall, which the profile places in advance, also
keeps a packet on its way that would arrive meanwhile until it ends, and a packet waits again for a
stall that has begun by the time it would arrive. A `hold` starts on command, as a relay's does:
what is on its way when it starts arrives when it is due, even meanwhile. So a block delays a
packet by no more than its own length, and reorders nothing by itself. A path loses what is on it for a flow that is half-opened or cut, as a
`Queue` does. `Fault::Stall` is the other thing, an outage
that drops what it gets. The two directions draw from streams of their own, and a profile draws the
same fates for the same seed whatever passed before it was set. Conditions count from the moment
the profile is set, and its packets may overtake those sent under the profile before, whatever the
jitter; `hold` starts a given time after the call.

`tests/fixtures/link_conformance.json` holds the loss, burst, reordering and delays that a set of
profiles must show, and what a stream shows under repeated holds, computed from these definitions. The relay's model is tested against it on a
virtual clock. The Explorer's `link_sim.rs` has its own tests and does not read this fixture.

## Limits

- Voice calls, load and soak runs are outside what this tool does. The scenarios drive the headless
  explorer; only `replication` drives a browser, on Windows.
- On Windows, give console commands that start with `/` to the tool from a shell that does not
  rewrite them as paths (in Git Bash: `MSYS_NO_PATHCONV=1`).
