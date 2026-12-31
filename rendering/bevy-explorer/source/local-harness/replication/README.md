# Measuring remote avatar playback

How another player's movement looks on this client, measured three ways: the replication rig
(headless, in `cargo test`), the self replica (the local player against its ghost in a running
web client) and two live sessions through a deployed Pulse server.

| File | What it does |
| --- | --- |
| `cases.json` | The one list of cases every layer runs: each hop's network, the movement script, the tier, the layers it is meant for, and the references they compare with |
| `reference-local.json` | What headed web sessions on a local server measured of `clean` and `n3` with `s62`, on sdk7testscenes 20,40: every metric of `replication_metrics.py` with its spread over the runs, their number and the builds. The rig's tests hold it to these |
| `rig-table.py` | Sums the rig's `cell` lines into its summary table, or sets two runs' perception measures side by side |
| `self-replica.mjs` | Plays scripted movements under `/net_impair` conditions in the web client, recording each with `/self_replica` |
| `self-replica-table.py` | Turns those recordings into the self-replica table |
| `s62-genesis.txt` | The path a production session's player took playing `s62` from the centre of Genesis parcel -115,-122, which the rig's `s62-genesis` source plays |

Both Python scripts run with [uv](https://docs.astral.sh/uv/) (`uv run <script>`), which installs
numpy for the table on first use. The recorder needs Node 24 and Chrome; it drives the page through
`../web-driver/driver.mjs`. Commands below run from `rendering/bevy-explorer/source`.

## The cases

`cases.json` describes each hard case once, for the rig, the self replica and the live tools
alike. A case sets the Pulse path hop by hop: `up` is the sender's hop to the server, `down` the
observer's hop from it. `livekit` sets both LiveKit hops; absent, the rig's cells take `down`
without its stall, as the rig's conditions do, and a play as the live tools' leaves LiveKit
unimpaired, as they do; `{}` leaves it unimpaired in both. Each hop takes
`delay_ms`, `jitter_ms` with `jitter` `uniform` (±, reorders), `fifo` (±, in the
order sent) or `nr` (a σ, in the order sent), `loss_pct` with `burst` (the mean run of a loss),
`reorder_pct` with `reorder_ms`, `duplicate_pct` (sends that arrive twice, of which the transport hands
over the first copy), `rate_kbps` with `queue_ms` (a bottleneck and the longest a send waits in its
queue; past it the send is dropped), `tail` (`pct`,
`mean_ms`, `max_ms`) and `stall` (`ms`, `at_ms` from when the conditions take effect, `every_ms`,
`spread_ms`). A stall without `at_ms` starts at a random point of its first period, and each
repeat comes up to `spread_ms` either way from a period after the one before, never within 100 ms
of the stall before, as the live relay places them; the models draw those points from the run's
seed, so a seed stalls at the same times on every run. `hold` blocks one hop for `ms` from the
script's `hold` step. The rig, the self replica's recorder and the live runner record a case with a
`hold` for the file's `after_hold_ms` past the end of its script, the player standing, so each sees
the catch-up whole. `late_replies_pct` is the share of its scene's replies that the sender's client takes in
a frame late, none when absent; the rig alone sets it (below). `sender_fps` is a weak sender's frame rates, `tier` and `distance_m` the
observer's, and `script` a key script of the file's `scripts` or `scenarios` (the rig's and the
recorder's own; a live run plays `s62` for it). `model_gap` says what the rig and the self replica
cannot model of a case; one that still runs is read with that limit, which the recorder writes into
the recording's `.meta.json`. A field the file does not define fails the parse.

A stall holds what it blocks and lets it out at its end, one send right behind the other; an outage
that loses it is another fault, and no case has one. A script's step presses `keys`, taps one (down
for the file's `tap_ms`, which every layer reads), waits `ms`, plays steps `during` it, or moves the
player with `move_to`: to `x` metres east and `z` north of where it stood when the script began, at
one speed over `ms`, or at once when `ms` is 0. `start` is where a script that needs a place of its
own begins (world metres, `z` north), and `observer` where a live run stands the observer of it;
absent, the live runner places it `distance_m` from the start. `until_clock` waits for the wall clock
(unix ms) to be `at_ms` into a period of `every_ms`: a scene that moves its platforms by that clock has
them at the same place then.

A step with `until_farther_m` or `until_closer_m` lasts until the sender is that far from the observer,
or that close, for at most `max_ms`. The live runner puts the observer 12 m to the side of the sender's
way, so a sender that runs past it never comes closer than that: `until_closer_m` has to be larger.

`layers` names what a case is meant for: `ci` (the rig), `self-replica`, `live` (every live run) and
`on-request` (a live run that names it). `ci` is not yet coverage: the rig's cells run the networks `n0` to
`n10`, `weak-sender`, `drifting-sender`, `u150-up` and `gap-2s`, and their own scenarios of the movements
below but `aoi-exit`, `shuttle`, `shuttle-6`, `turn-stop`, `cold-start`, `turn-into-jump` and
`teleport-run`, the scenery from `ledge` down under `n0` and `n1`, and the tests of the spec run (below) play `clean`, `wifi-spike`, `pause-1.0`, `pause-3.0` and, with `s62`,
`n3`. Of every other `ci` case, CI checks only that it maps to the link model or names its `model_gap`. `references` are the recorded sessions the layers compare with:
`local`, our own server on the measuring machine, and `production`, a deployed one. `path_ms` there is the
one-way delay to that server. It belongs to the reference, so no case has it, and only a comparison with
that reference adds it.

| Network | Sender's hop | Observer's hop | Meant for |
| --- | --- | --- | --- |
| `clean` | 0 | 0 | CI, self replica, live |
| `clean-mid` | 0 | 0; middle tier | CI, live on request |
| `clean-far` | 0 | 0; far tier | CI, live |
| `u100-up` | 100±20 ms | 0 | CI, live on request |
| `u150-up` | 150±30 ms | 0 | CI, live |
| `fifo100-up` | 100±20 ms in order | 0 | CI, live |
| `fifo150-up` | 150±30 ms in order | 0 | CI, live |
| `j30-up` | 30±30 ms | 0 | CI, live |
| `j30-up-far` | 30±30 ms | 0; far tier | CI, live |
| `j30-both` | 30±30 ms | 30±30 ms | CI, live |
| `j30-nr-both` | 30±30 ms in order | 30±30 ms in order | CI, live on request |
| `loss3-both` | 30 ms, 3 % lost | 30 ms, 3 % lost | CI, live |
| `loss10-up` | 30 ms, 10 % lost | 0 | CI, live on request |
| `wifi-spike` | 20±5 σ ms in order | 20±5 σ ms in order, out 0.3 s every 8 ± 4 s | CI, live |
| `dl-burst` | 30 ms | 30 ms, 5 % lost in bursts of 3 | CI, live |
| `mobile-4g-both` | 100±12 σ ms in order, 4 % lost in bursts of 2 | 100±12 σ ms in order, 4 % lost in bursts of 2 | CI, live |
| `home-wifi-both` | 32±7 σ ms in order, 2 % lost in bursts of 2 | 32±7 σ ms in order, 2 % lost in bursts of 2 | CI, live |
| `handover-obs` | 40±5 σ ms in order | 40±5 σ ms in order, out 1.5 s every 15 ± 3 s | CI, live |
| `bloat-up` | 250±50 σ ms in order, 10 % up to 1000 ms later | 5 ms | CI, live |
| `rate-up` | 30 ms, 12 kbit/s with a 300 ms queue | 0 | CI, live on request |
| `dup-reorder` | 30 ms, 5 % reordered, 2 % twice | 30 ms, 5 % reordered, 2 % twice | CI, live on request |
| `sender-stall-2s` | 40 ms, out 2 s every 15 ± 3 s | 40 ms | CI, live |
| `pause-0.5` | 40 ms; held 0.5 s mid-run | 40 ms | CI |
| `pause-1.0` | 40 ms; held 1 s mid-run | 40 ms | CI, live |
| `pause-1.3` | 40 ms; held 1.3 s mid-run | 40 ms | CI |
| `pause-1.5` | 40 ms; held 1.5 s mid-run | 40 ms | CI |
| `pause-1.7` | 40 ms; held 1.7 s mid-run | 40 ms | CI |
| `pause-1.8` | 40 ms; held 1.8 s mid-run | 40 ms | CI |
| `pause-2.0` | 40 ms; held 2 s mid-run | 40 ms | CI, live |
| `pause-3.0` | 40 ms; held 3 s mid-run | 40 ms | CI, live |
| `real-realm` | the deployment's | the deployment's | live on request |
| `n0` | 5 ms | 5 ms | CI |
| `n1` | 40±10 ms | 40±10 ms | CI |
| `n2` | 80±40 ms, 2 % lost in bursts of 3, 5 % reordered | 80±40 ms, 2 % lost in bursts of 3, 5 % reordered | CI, live on request |
| `n3` | 30 ms, 10 % lost | 30 ms, 10 % lost | CI, live |
| `n4` | 40±10 ms | 40±10 ms, out 0.5 s once | CI |
| `n5-livekit-late` | 40±10 ms; LiveKit 115±10 ms a hop | 40±10 ms | CI |
| `n5-pulse-late` | 115±10 ms; LiveKit 40±10 ms a hop | 115±10 ms | CI |
| `n6` | 150±30 ms | 150±30 ms | CI |
| `n7` | 250±50 σ ms in order, 10 % up to 1000 ms later | 250±50 σ ms in order, 10 % up to 1000 ms later | CI |
| `n8` | 60±20 ms, 20 % lost in bursts of 4 | 60±20 ms, 20 % lost in bursts of 4 | CI |
| `n9` | 40±10 ms | 40±10 ms, out 2 s every 10 s | CI |
| `n10` | 250±50 σ ms in order, 20 % lost in bursts of 4, 10 % up to 1000 ms later; a sender at 10 to 20 fps | 250±50 σ ms in order, 20 % lost in bursts of 4, 10 % up to 1000 ms later, out 2 s every 10 s | CI |
| `weak-sender` | 40±10 ms; a sender at 10 to 20 fps | 40±10 ms | CI, live on request |
| `drifting-sender` | 5 ms; a sender at 17 fps | 5 ms | CI, live on request |
| `gap-2s` | 40±10 ms | 40±10 ms, out 2 s once | CI |

| Movement | What the sender does | Meant for |
| --- | --- | --- |
| `aoi-exit` | The sender runs out past the server's 200 m area of interest, waits, and comes back | live on request |
| `shuttle` | The sender sprinting 40 m back and forth at 10 m/s, the sprint held throughout: eight 4 s legs, seven turns with no stop | CI, live |
| `shuttle-6` | The sender moved 24 m back and forth at exactly 6 m/s: eight 4 s legs of one straight, without keys | CI, live |
| `startstop` | Jog bursts of 1.2 s with pauses of 0.15, 0.3, 0.6, 1.5, 0.15, 0.3 s, then walk bursts with 0.3 and 0.6 s | CI, self replica |
| `reverse` | W 2 s, S 2 s, W 2 s (180° turns on the move); stop; W 1.5 s, S 0.6 s, W 1.5 s | CI, self replica |
| `turn90` | W 2 s, D 2 s, W 1.5 s (90° turns on the run); stop; W 1.5 s, A 1.5 s | CI, self replica |
| `zigzag` | W held, A and D swapped every 0.7 s for 5 s; stop; every 0.35 s for 3 s | CI, self replica |
| `turn-stop` | W 2 s then D 0.3 s and release; W 2 s then S 0.25 s and release; W 2 s then W+D 0.3 s and release | CI, self replica |
| `cold-start` | Stand 8 s (the observer has joined, nothing is sent), W 3 s, stand 6 s, W 3 s, stand 3 s | CI, self replica |
| `stand` | Stand 10 s | CI |
| `walk` | Stand, walk 3 s, stop | CI |
| `start-after-standing` | Stand 5 s, jog 2 s, stop | CI |
| `jog-from-start` | Jog from the first frame for 4 s, stop | CI |
| `walk-from-start` | Walk from the first frame for 4 s, stop | CI |
| `jump-standing` | Two jumps from standing | CI, live |
| `jump-running` | Two jumps on a jog | CI, live |
| `double-jump` | A jump from standing and an air jump near its top | CI, live |
| `glide` | On a jog, a jump, an air jump, the glider open for 1.8 s and closed in the air | CI, live |
| `turn-into-jump` | A jog that turns 90° as it jumps and 90° again near the landing | CI |
| `teleport-run` | A jog, moved at once to 20 m east of where it began, and 2 s later to where it began, with the key held | CI, live |
| `ledge` | A jog west off the Locomotion Track's 4.7 m ledge and the fall from it | CI, live |
| `platform-ride` | A step onto a platform that carries the player 20 m at 2 m/s, stops 1 s and carries it back, and a step off | CI, self replica, live |
| `platform-walk` | A walk with, against and across a platform moving at 2 m/s, and a step off at its far end | CI, self replica, live |
| `platform-ride-slow-sender`, `platform-walk-slow-sender` | The two above from a sender on a slowed machine, with 23 % of its scene's replies a frame late | CI |
| `platform-lift` | A step onto a lift, 6 m up and down at 1.5 m/s, and a step off | CI, self replica, live |
| `platform-rotate` | A step onto a platform that turns at 30° a second, one turn 2 m off its centre, and a step off | CI, self replica, live |
| `stairs` | Six 0.3 m steps up and down, at a walk and at a jog | CI, self replica, live |
| `slopes` | A jog up a 10° slope, down a 20° one, and up and down a 30° one | CI, self replica, live |
| `bumps` | A jog there and back and a walk over ridges 0.27 and 0.47 m high in turn, 2 m apart | CI, self replica, live |
| `wall` | A jog straight into a wall, held there, then into it at an angle and along it | CI, self replica, live |

The cases from `ledge` down meet scenery of the Locomotion Track, the scene of the `local` reference, so they
play only there. Its platforms start each round trip at a multiple of their period (22 s across, 11 s for the
lift) of the wall clock, and wait at the start for 1 and 2 s: the scripts step on in that wait. The turning
one never stops: at a multiple of its 12 s it has a side to the player, and the script steps on then.

The rig plays them on the scene's colliders. `track-geometry.json` holds every box of the scene and the path
of each platform, written from the scene's own source, so no number of it is typed twice:

```sh
(cd movement-scene && pnpm install)
node local-harness/replication/track-geometry.mjs <sdk7-test-scenes>/scenes/20,40-locomotion-track          # write
node local-harness/replication/track-geometry.mjs <sdk7-test-scenes>/scenes/20,40-locomotion-track --check  # compare
```

The source moves by the client's own step of the local player (`player_step` in `crates/user_input`: the
carry of a platform, the way out of a collider, the sweep, the ground), and the observer's run-ons through
the same colliders by the client's own sweep. What asks for the player's velocity in a client is the movement
scene, which runs in a scene runtime; the rig stands in for its ground half
(`crates/avatar/src/replication_sim/walker.rs`) with its constants, which a test compares. So a run of the
rig differs from a live one where the scene misses a frame: a live player's climb or landing can then run a
frame long. A platform moves every frame, but a client reads its velocity once a tick of its scene, and the
reply to a tick can come a frame late: the client then sends about twice the platform's velocity, and about
half of it on the next frame. The rig's source reads it the same way
(`crates/avatar/src/replication_sim/scene_ticks.rs`), with the share of late replies the case gives as
`late_replies_pct`. The platforms' cases give none: in five live sessions of `platform-ride` and `platform-lift`,
on a machine in its balanced power mode, 0 to 0.2 % of the replies were late (0 at the median), read from the
velocities the server received. The cases named `-slow-sender` give 23 %, as fitted to the speeds the observer
drew in one live session of `platform-ride` with the machine in its power saving mode. No run compared the two
modes on one build, so the mode is the likely cause and not a proven one. The rig's
clock reads zero where every platform starts its round trip. CI does not run `--check`: run it when the scene
changes. The rig's own `platform_ride` and `platform_walk` cells still play its scenarios on flat ground.
A rig cell whose network or scenario is missing here fails.

A play of a case against the reference `production` adds its `path_ms` to the sender's uplink, the
observer's downlink, the observer's uplink that its resync requests take, and both LiveKit hops:
where losses or outages make the observer resync, the round trip decides how long a lost state stays
lost. On the way down the path comes before the observer's own network: a send reaches the hop's stall
only after crossing it, and the stall releases it after the hop's own delay, so the path delays the
stream but lengthens no hole (`LinkSpec::path_ms` in the link model). On the way up it comes after the
client's network and adds to the hop's delay. Without it the rig and the self replica lag 133 to 150 ms
less than production on `clean`. The spec run takes the reference from `REPLICATION_SIM_REFERENCE`, the
self replica from `/net_impair <case> --reference production`; unset, it is `local`. Live sessions on a
local server compare with `local`; on a deployed server the path is real and the tools add nothing.

`hosts` runs the live rig's sending browser and its connection under a case's network in the
models, as the live tools meet them under every case: a browser client hands each Pulse input to
its network some milliseconds after the frame that made it (a Gaussian of σ 1.6 ms, and 11 % of
the inputs held a further 6 ms on average), measured from the relays' logs of five clean headed
sessions (`crates/avatar/src/link_sim.rs`, `HostPath`), and the clients' WebTransport connection
probes on both Pulse hops: when no other datagram follows a lost one within the probe timeout (the
round trip, which is the impaired hop as the way back is clean, with a reference's path both ways, and
25 ms), QUIC sends two probes, and a burst of losses spends itself on them as the
relay's loss chain meets every datagram; a lost reliable message goes again once the probes are
acknowledged, a hop past the probe timeout (on the live relay a lost full state goes again 91 ms
after it at the median under a 30 ms hop). The observer's client runs its frames back to back on
one thread, whose event loop reads the browser's datagrams about once a frame, so it takes a Pulse
message in, and stamps its receipt, 1 to 2 frames after it arrived, 1.5 at the median (on the
live relay a receipt comes 19, 26 and 35 ms after the datagram's release at the 10th, 50th and
90th percentiles, never sooner than 17.7 ms). Its playback reads the engine's real clock, the
instant the previous frame finished rendering, so each receipt leads the clock of the frame that
reads it by 12 ms, at most a frame (on the live client 10.0, 11.9 and 17.3 ms at the 10th, 50th
and 90th percentiles at 60 frames a second). A resync request the decoder makes of a delta leaves
as that frame reads it, and one the playback makes on its next frame:
on the live relay a request leaves 20 to 25 ms after the delta that made it at the median, and
the server's next tick answers it 43 to 44 ms later. A native client stamps each message as it
reads it off the socket. It is on for the cases the live tools play and off for
the models' own (`scenarios`); `/net_impair <conditions> --hosts on|off` sets it in the self
replica, where `clean` names the rig's profile, so the live case is `clean --hosts on`.
A local Pulse server on the default Windows timer also sends each tick's messages when that
timer wakes, up to 15.625 ms late; the live rig's server raises its timer resolution, so the
models leave this out unless `--server-timer on` (`Net::with_server_timer`) puts it back to
compare with recordings of such a server.

The live tools' relay impairs only the way down to the observer, so in a case they play, and
under the hosts in any case (`--hosts on`, or a case of the models' own played on a key script
by `REPLICATION_SIM_SCRIPT`), the models send the observer's resync requests up unstalled and
without loss, over the reference's path alone; the models' own cases without the hosts send them up a
hop of the downlink's conditions, as the rig's cells do. `/net_impair <case> --hosts on` plays a
case of the file as the live tools play it, the models' own among them, with LiveKit as they leave
it.

The `shuttle` script sprints 40 m back and forth at 10 m/s and `shuttle-6` covers 24 m at 6 m/s, both
turning every 4 s, so read their Δv split into the straight and after a turn: most of their samples lie
within 2 s of a turn. The engine zeroes the player's velocity at the end of each `shuttle-6` leg.

Every network a rig cell runs under is the case of the same name (`n0` to `n10`, `weak-sender`,
`drifting-sender`, `u150-up`, `gap-2s`, `clean`), and `cargo test -p avatar --lib --
link_cases every_network_of_the_cells` fails when the two differ (the cells run no hosts) or a
case the models should run does not map to the link model. `/net_impair <case>` sets a case's
network in the self replica, so `self-replica.mjs --profiles` takes case names too, and serves the
ghost at the case's `tier`. It refuses the cases the self replica cannot run (a deployed realm, a
wait for a distance), a case with a `hold` under a script without the step (`--scenarios j4p`
has it), and a single stall (`n4`, `gap-2s`) under a script that stays in place. The rig's
spec run plays the cases' key scripts as the live drivers do (below), and `cargo test -p avatar --lib
replication_sim::spec_run` fails when its reading of a script's marks, stretches and length moves from
the file's.

## Reproducing the measurements

### The replication rig

```sh
cargo test -p avatar --lib replication_sim -- --nocapture --test-threads=1 > rig-after.txt
uv run local-harness/replication/rig-table.py rig-after.txt [--before rig-before.txt]
```

Each `cell` line is one scenario under one network condition, the worst of three runs at 60, 30
and 144 fps (`crates/avatar/src/replication_sim/cells.rs`). The table gives the latency past the
network (median over the cells), the jerks and the jump apex errors (sums over the cells), and
the position P95 of `glide_n2` and `jog_n4`. To compare two receivers, run the same command on each
checkout and pass the earlier output as `--before`: only the cells both have are counted, and
positions and jerks are taken at each cell's single best shift, so both receivers are measured the
same way.

Each `cell` line also ends with the cell's perception measures, M1 to M13 (`perception [key=value
...]`, `crates/avatar/src/replication_sim/perception.rs`): the velocity jumps on smooth motion, in
each kind of event's window and over the start, the speed's modulation, the pairs of states that
are not drawn as one cubic, stops, take-offs, backward steps, freezes, turns, the playhead's rate,
sideways motion, smoothness and the position's error across the ground and in height apart. The
cells hold the ones with a bar as they hold their other measures. [Sources](#sources) lists where
each measure and its bar come from.

The cells measure whatever the receive path draws; they do not name an interpolation. To compare
another way of drawing the pairs, run the same cells with `RIG_EDGES` set to any name
`/remote_playback edges` takes (`shared`, `two-piece`, `old`, `linear`; unset, the shipped edges)
and set the two runs side by side:

```sh
RIG_EDGES=shared cargo test -p avatar --lib replication_sim -- --nocapture --test-threads=1 > rig-shared.txt
uv run local-harness/replication/rig-table.py rig-after.txt --edges rig-shared.txt [--cells jog_n1,glide_clean]
```

With other edges the cells print their lines and hold nothing, since each cell's list records the
shipped edges. M5 classes each pair as the edges played draw it: one cubic, one cubic with a slope
clamped, two pieces with a step, or a line (`old` is not classed). `RIG_EDGES` reaches the cells
only; the bad-network, gait and silence tests keep the shipped edges. The table gives each measure
with its bar over the cells, then cell by cell, with ✗ past a bar.

Each cell's scenario lasts a few seconds, so a cell is mostly the start of a session, and a
network's rarer events (a burst of loss every 15 s) may not fall in it. For a long session, the
ignored tests under `looped` print the same `cell` lines with each scenario's script played ten
times over, and hold them to nothing:

```sh
cargo test -p avatar --lib replication_sim::cells::looped -- --ignored --nocapture --test-threads=1 > rig-looped.txt
```

To read the rig's runs with the analyzers of the other layers, set `REPLICATION_SIM_DUMP` to a
directory (a relative one from this workspace, `rendering/bevy-explorer/source`, where these
commands run): each run of each cell, but the bad network's and the one stamped on
arrival, is written there as a self-replica recording
(`<cell>__<fps>fps_s<seed>.jsonl`, `<cell>_looped__…` for a looped cell; format in
`crates/avatar/src/replication_sim/dump.rs`), with the rig's own measures of the run in its
footer, and each cell also prints its 60 fps run's report as an `fps60 <cell> | …` line beside the
worst of its three runs. A scenario of a few seconds is too short for a 5 s window once a second is
cut at each end, so compare layers on the spec run below. Unset, the cells write and print nothing
more.

The spec run plays the cases of `cases.json` as the live tools play them: each hop's network of
the case, its key script (`s62`, `j4p`) expanded step by step as the live drivers press the keys,
its length and its tier, at 60 observer frames a second. The keys move the source at the movement
scene's walk, jog and sprint with the camera facing north (along `look_at` for a case with a `start`),
`Space` jumps, jumps again in the air and
opens the glider, and a `move_to` moves the source at one velocity. On the ground each axis moves on
its own, as in the movement scene (`horizontal.ts`): a held one speeds up at 20 m/s², 25 once keys
have been held a while, and keeps its speed when its key flips sign; a released one stops at once.
So a reversal takes one frame, and a turn from one axis to the other starts from rest. The cells'
scenarios keep turning and slowing at 20 m/s². In the air every source, the cells' included, moves as
in the scene (`vertical.ts`, `horizontal.ts`), at the numbers the rig reads from its `constants.ts` as
it compiles: a held key slows the rise and the fall half as much, so a tap from standing rises 1.34 m
and lands after 0.77 s; an air jump waits 0.32 s from the first press, holds the height for 0.2 s and
launches at 8 m/s along the keys; the glider opens 0.52 s after the air jump's press at the soonest.
The source plays under the movement scene, its clips on
Pulse as the live clients send them: the scene's locomotion clip and its speed follow the scene's
movement blend, which falls for a third of a second and more after a stop, so a stop lost on the
way to the observer shows at the next delta, as on the live rig, not after a second of silence.
A case with a hold is played twice over on one connection, its hold in each play, and the second play
is written, its times counted from its start: live sessions repeat such a case, so their observer has
measured the player's delay well before the hold. An observer new to the player halves its delay as the
jog starts and is still growing it back when the hold comes.
A case the rig cannot play is printed with the reason
(`spec <case> | left out: …`): a case of the rig's own scenarios, a deployed realm, a stall the link
model cannot place, a script step that waits for the observer at a distance (`aoi-exit`), a teleport
(`teleport-run`). A
case's `model_gap` is printed beside its runs. Each run is written as `<case>__60fps_s<seed>.jsonl`:

```sh
REPLICATION_SIM_DUMP=rig-spec cargo test -p avatar --lib replication_sim::spec_run::tests::spec_run -- --ignored --exact --nocapture > rig-spec.txt
uv run local-harness/replication/replication_metrics.py rig-spec/u150-up__60fps_s*.jsonl --cell
```

The second command needs the shared metrics (`replication_metrics.py`,
https://github.com/decentraland/dcl-one/pull/5196).

`REPLICATION_SIM_CASES=clean,u150-up` runs only those cases; `REPLICATION_SIM_SEEDS` sets how many
seeds each runs. Unset, that is 20, and 60 for `n3`, the least to compare with recorded sessions: over
ten, the spread between seeds alone can put a case outside the agreement. `REPLICATION_SIM_SCRIPT=s62`
plays that script in every case but those of the scenery in place of its own, for a network of the rig's own scenarios (`n3`,
`j30-both`) that live sessions ran with `s62`, as those sessions ran it: under the hosts, LiveKit as
they leave it and the observer's resync requests up unimpaired. `REPLICATION_SIM_REFERENCE=production`
adds the path to the deployed server, to compare with its sessions. The looped cells repeat a one-off stall in every play, every 5 to 8 s, so
they are no stand-in for a case whose stall comes once or at random.

`REPLICATION_SIM_SCRIPT=s62-genesis` plays `s62` over the ground the live sessions on a deployed
server play it on, from the centre of Genesis parcel -115,-122. There the player runs up and
down the terrain: its speed moves between 2.6 and 9 m/s on a jog, and over its steady motion its
velocity changes by 0.48 m/s over a tenth of a second at the 90th percentile, where on the flat
ground of the plain `s62` the source moves at the movement scene's 8 and 10 m/s exactly and
changes by none. The source keeps the script's keys, facing and clips and moves along `s62-genesis.txt`, the
path of the moving player of a production session without impairment (30 points a second, each
moving stretch shifted onto the script's start of it, standing between them), at the velocity
that path gives. Velocity jumps on a source whose speed holds and on one whose speed changes are
different measures, so compare a live session on the parcel with the rig on `s62-genesis`, not on
`s62`.

On `s62` the rig is held to the headed sessions of `reference-local.json`, with no path to a server on
either side: its jumps and median position error on `clean`, and its lag on `clean` and `n3` (`cargo test -p avatar --lib --
as_the_local_sessions_do`).

A key script's client renders on the recorded clients' frame clock, and its player moves by each frame's own
length, as a live client's does. The display refreshes every 16.667 ms; a frame strays 1 ms about its
refresh, one in five comes later still, by 2 ms on average, and about five frames in a thousand slip the
clock by 2.5 ms or more, 6.5 ms on average. The slips slide the frames against the server's 50 ms ticks, so a
run meets many phases between them. With the player kept on the exact frames and only the sends spaced by
that clock, the observer jumps twice as often as a live one. The player moves by
each frame of its client's clock for the whole of that frame, its first from standing too, with the keys held
as the frame begins, as the movement scene steps it; the clock's frames meet the keys at other moments in
each run, so the runs end their legs at different points of the 6.3 cm position grid, as far on average as
on the exact frames. The platforms move as the engine's tween moves the scene's, so one that waits between
its legs stands exactly still. The movement scene's clip goes out a frame ahead of the velocity it belongs to
as the player slows: a walk's stop sends its last velocity from the place it rests at, then its rest a pace of
0.1 s later. A start sends two inputs a frame apart, and its jog 300 ms after its walk; a jog's stop sends
the walk it falls to 33 ms after the player stands. The cells' own scenarios do none of this.

### The self replica

The self replica plays what this client sends other players back through a model of the network
and the remote-avatar receive path, drawn as a ghost (`/self_replica`, `/net_impair`: the Explorer
readme, "Agents and tests"). Player and ghost share one clock, so no clock offset is estimated.

`/self_replica` and `/net_impair` are preview-only commands, as `/noclip` is, and the debug
panel's "Self replica" section shows in preview alone. Preview is the engine's `PreviewMode`: the
`--preview` launch option natively, the `preview` entry-url parameter on the web
(`http://localhost:5173/?preview&...`), or the editor. The engine registers the commands only when
it starts in preview, and runs them only while the player is in the realm it started in: preview
holds that realm. Preview also keeps failed assets from backing off, asks for no asset manifests,
keeps scenes' geometry and colliders past their parcels, and opens the realm's preview socket,
which a deployed world does not answer (the engine retries it every 5 s); none of that changes
the sender or the playback. The recorder below opens the page with `?preview`.

1. Build and serve the web client: `just wasm` (the Explorer readme, "Web client"). It serves
   `http://localhost:5173/` with the movement scene's preview on :8101, which the page runs as its
   default portable.
2. Record and tabulate:

   ```sh
   node local-harness/replication/self-replica.mjs --out sr-after --pulse 127.0.0.1:7743 --cert <sha-256>
   ```

   It opens the page in preview (`?preview`) and signs in a guest (`?guest=1`) on the
   Locomotion Track (world `sdk7testscenes.dcl.eth` on
   `decentraland.zone`, parcel 20,40) and plays every cell, 4 conditions × 14 scenarios: the
   manoeuvres on its open, flat ground, the others on its scenery. `--pulse` and `--cert`
   name the Pulse server the page connects to and its
   self-signed certificate's SHA-256 (`pulseServer`, `pulseCertificateHash`), as the live
   sessions do. The page asks before it takes either from a link; the recorder answers that gate
   for these two values and stops at any other. A cell under a case of `cases.json` (`clean` among the four) runs only when
   `/self_replica start` replies `overPulse: true`: the client's Pulse connection carries the
   scene animation, as the live clients' does, so the clip and its speed go in its Pulse inputs
   and a stop lost on the way to the ghost shows at the next delta. Without it the clips go in
   the animation packet, nothing the server keeps changes after a stop, and the recorder refuses
   the cell. The recording's header says which (`overPulse`). It writes one
   `<profile>__<scenario>.jsonl` recording and a `.meta.json` per cell, then `table.md`. `--dry-run` prints the cells and each
   scenario's timeline without a browser; `--headed` shows the window (keep it in front: a
   hidden page stops drawing). Two builds compare with
   `uv run local-harness/replication/self-replica-table.py sr-after --before sr-before`.

   To play where the live sessions on a deployed server play and where the rig's `s62-genesis`
   source was recorded, from the centre of Genesis parcel -115,-122 over its terrain, add
   `--base-domain decentraland.org --realm https://realm-provider-ea.decentraland.org/main
   --position -115,-122 --start -1832,-1944 --scenarios s62`: the page opens on that realm, the
   recorder teleports the player to the parcel's centre before each cell, as it does to 20,40 on
   the Locomotion Track, and refuses a cell whose player stands more than 1 m from where the live
   sessions' player starts (`--start`, world metres east and north). A neighbouring parcel's
   slopes differ: from -117,-124 the player climbs and descends for almost half its motion where
   the live sessions' player does for under a third.

Scenarios (`--scenarios`) are the key scripts of `cases.json`, plain key input relative to the camera.
Without the option it plays the single manoeuvres above (`startstop`, `reverse`, `turn90`, `zigzag`,
`turn-stop` and `cold-start`) and, on the Locomotion Track, the cases of its scenery from `platform-ride` to
`wall`, each from its own `start`. There the ghost plays where the player does (offset 0), so that both meet
the same scenery; elsewhere it is drawn `--offset` metres east, 1 by default. In another realm it
leaves those out, and refuses one named in `--scenarios`.
`aoi-exit` waits for the observer at a distance, which the ghost never is, so the recorder refuses it.

Conditions (`--profiles`, any `/net_impair` name); the default four:

| Profile | Network on each hop |
| --- | --- |
| `clean` | no delay, jitter or loss |
| `n1-nr` | 40 ms, jitter σ 5.8 ms that never reorders |
| `n2-nr` | 80 ms, jitter σ 23 ms that never reorders, 5 % reordered, 2 % lost in bursts of 3 |
| `n4-nr` | `n1-nr` with the ghost's downlink stalled for 500 ms, 2.0 s after the conditions are set; the recorder sets them again at the first sustained motion, so the stall lands in motion |

`n7` to `n10` (bufferbloat, congested Wi-Fi, mobile handovers, all of them) and `weak-sender` (a
sender at 10 to 20 frames a second) are the bad networks; the receiver should degrade gracefully
there rather than meet the table's numbers.

Each cell starts the ghost with every playback setting at its default, after
`/remote_playback reset`.

The table gives, per condition, the median over the scenarios of:

- **L**, how far the ghost runs behind the player, ms: the single time shift that lines the ghost
  up with the player best (smallest median distance while the player moves).
- **E P95**, the position error at the ghost's playhead, cm: the horizontal distance between the
  ghost and where the player was at the time the ghost plays.
- **Extrapolating**, % of moving frames: frames played past the newest received state, over the
  frames where the player or the ghost moves (a standing player sends nothing).
- **Δv P99**, m/s: the change of horizontal velocity over 0.1 s, less the player's own, as the rig's
  `velocity_jump`.

`self-replica-table.py --help` gives the exact definitions and the frames left out around
teleports; `--cells` adds one row per recording.

To judge a change, record the same matrix, with the same `--scenarios`, on the build before it and print both with
`--before`. The profiles with loss vary from run to run, so compare their rows over several runs.

By hand, in a page opened with `?preview` (natively, `--preview`): `/net_impair n2-nr`, then
`/self_replica start --offset 1` (`/remote_playback reset` brings the playback defaults back),
and walk, jog, turn, stop and jump; the ghost, a metre east, follows without stepping back,
popping or running past a stop. `/self_replica drain` until empty gives the same
recording.

### Two live sessions

Two players through the deployed Pulse server, one watching the other. This is done by hand:

1. Serve the web client as above and open
   `http://localhost:5173/?guest=1&baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40`
   in two browser profiles (or a normal and a private window), so the guests are two players: A
   moves, B watches. Keep both windows visible side by side: a hidden page stops drawing.
2. Stand A within 32 m of B for the near band. For the far band, start A 73–83 m from B.
3. In B, select A with `/movement_profile <A's name or wallet>` (without one it reads the first
   remote player), then read `/foreign_movement` while A moves: `timeline.delay_target_ms` is the
   delay B's receiver holds for A, `timeline.extrapolating` whether it is playing past the newest
   state, `interval` the measured gap between A's deltas (about 0.2 s in the far band).
4. Play the scenarios above with A's keys and watch A in B's window: starts, stops and reversals
   without stepping back, popping or running past a stop.

Live latency includes the uplink, the server and the downlink, and varies by session more than by
run.

The measurement sessions on a deployed server play the key scripts of `cases.json` in Genesis
rather than on the flat Locomotion Track: both clients open on parcel -117,-124
(`?baseDomain=decentraland.org&position=-117,-124`, no realm), and the moving player starts each
script at the centre of parcel -115,-122. The terrain there changes the moving player's speed as it climbs and descends, which the
rig plays with its `s62-genesis` source and the self replica from the same start.

## Sources

The perception measures (M1 to M13) and the bars the cells hold come from these works. A bar
taken from a study of one character in view is applied to remote avatars as an assumption.

| Measures | What is taken | Source |
| --- | --- | --- |
| M1, M2: velocity change over 0.1 s | 0.13 m/s at d′ 0.25, about 0.4 m/s at d′ 1; horizontal more visible than vertical | Reitsma and Pollard 2003, Perceptual metrics for character animation: sensitivity to errors in ballistic motion, https://doi.org/10.1145/882262.882304 |
| M3: speed modulation | a sudden change of speed seen at about 12 % (P 0.5) | Hick 1950, The threshold for sudden changes in the velocity of a seen object, https://doi.org/10.1080/17470215008416572 |
| M3 strict, M10: speed and tempo | speed discrimination near 5 % (Weber fraction) | McKee 1981, A local mechanism for differential velocity detection, https://doi.org/10.1016/0042-6989(81)90095-X |
| M4: perceived velocity | the eye low-passes velocity with τ about 40 ms | Werkhoven, Snippe and Toet 1992, Visual processing of optic acceleration, https://doi.org/10.1016/0042-6989(92)90095-Z |
| M5: pairs not drawn as one cubic | a cubic through each state's sent velocity; linear at 10 states a second pulses at every state | Fiedler 2014, Snapshot interpolation, https://gafferongames.com/post/snapshot_interpolation/ |
| M5: clamped slopes | monotone cubic slopes | Fritsch and Carlson 1980, Monotone piecewise cubic interpolation, https://doi.org/10.1137/0717021 |
| M6: stops | dead reckoning overshoots the stop point; the error at one physical time | Aggarwal et al. 2004, Accuracy in dead-reckoning based distributed multi-player games, https://doi.org/10.1145/1016540.1016559 |
| M7: take-off and gravity | g_eff within 0.92 to 1.30 of the source's (d′ 0.25); a lighter gravity more visible than a heavier one | Reitsma and Pollard 2003, above |
| M8: backward, freeze, ghost move | freezes of 100 to 350 ms disturb; yaw noise up to 4° barely matters | Toothman and Neff 2019, The impact of avatar tracking errors on user experience in VR, https://doi.org/10.1109/VR.2019.8798108 |
| M8: rest drift | displacement threshold about 1.5′, lower next to a reference | Legge and Campbell 1981, Displacement detection in human vision, https://doi.org/10.1016/0042-6989(81)90114-0 |
| M9: turns | the point of a turn is misplaced by about 15′, so the corner cut is not tightened | Nieman, Sheth and Shimojo 2010, Perceiving a discontinuity in motion, https://doi.org/10.1167/10.6.9 |
| M10: playhead rate | slowing goes unnoticed far more than speeding up | Pražák, McDonnell and O'Sullivan 2010, Perceptual evaluation of human animation timewarping, https://doi.org/10.1145/1899950.1899980 |
| M11: sideways motion | foot sliding is visible | Pražák, Hoyet and O'Sullivan 2011, Perceptual evaluation of footskate cleanup, https://doi.org/10.1145/2019406.2019444 |
| M12: smoothness | LDLJ and SPARC | Balasubramanian et al. 2015, On the analysis of movement smoothness, https://doi.org/10.1186/s12984-015-0090-9 |
| M13: position error | an engineering bar, not a perceptual one: the export error of Aggarwal et al. at the playhead, horizontal and vertical apart (Reitsma and Pollard) | Aggarwal et al. 2004, above |

## Checks

```sh
uv run local-harness/replication/self-replica-table.py --selftest
node local-harness/replication/self-replica.mjs --dry-run
```

The self-test checks the four metrics on synthetic recordings (a ghost that plays the player
exactly reads L at its delay and no error); the dry run checks the options and the timelines.
