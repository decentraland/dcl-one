# Measuring remote avatar playback

How another player's movement looks on this client, measured three ways: the replication rig
(headless, in `cargo test`), the self replica (the local player against its ghost in a running
web client) and two live sessions through a deployed Pulse server.

| File | What it does |
| --- | --- |
| `cases.json` | The one list of cases every layer runs: each hop's network, the movement script, the tier, the layers it is meant for, and the references they compare with |
| `link_conformance.json` | What a set of networks does to a stream of packets, which `link_sim` and the end-to-end tool's fault link are both tested against |
| `reference-local.json` | What headed web sessions on a local server measured of 30 cases, on sdk7testscenes 20,40: every metric of `replication_metrics.py` with its spread over the runs, their number and the builds. The rig's tests hold it to `clean` and `n3` |
| `reference-production.json` | The same of six cases, on that server with the path to a deployed one on every hop |
| `reference-dcldev.json` | The same of eight cases, on the deployed server of dcl.dev |
| `rig-table.py` | Sums the rig's `cell` lines into its summary table, or sets two runs' perception measures side by side |
| `self-replica.mjs` | Plays scripted movements under `/net_impair` conditions in the web client, recording each with `/self_replica` |
| `self-replica-table.py` | Turns those recordings into the self-replica table |

Both Python scripts run with [uv](https://docs.astral.sh/uv/) (`uv run <script>`), which installs
numpy for the table on first use. The recorder needs Node 24 and Chrome; it drives the page through
`../web-driver/driver.mjs`. Commands below run from `rendering/bevy-explorer/source`.

## The cases

`cases.json` describes each hard case once, for the rig, the self replica and the live tools
alike; no layer keeps a network of its own. A case sets the Pulse path hop by hop: `up` is the
sender's hop to the server, `down` the observer's hop from it. No case impairs LiveKit: movement and
the animation a scene drives both go over Pulse. Each hop takes
`delay_ms`, `jitter_ms` with `jitter` `uniform` (±, reorders), `fifo` (±, in the
order sent) or `nr` (a σ, in the order sent), `loss_pct` with `burst` (the mean run of a loss),
`reorder_pct` with `reorder_ms`, `duplicate_pct` (sends that arrive twice, of which the transport hands
over the first copy), `rate_kbps` with `queue_ms` (a bottleneck and the longest a send waits in its
queue; past it the send is dropped), `tail` (`pct`,
`mean_ms`, `max_ms`) and `stall` (`ms`, `at_ms` from when the conditions take effect, `every_ms`,
`spread_ms`). A stall without `at_ms` starts at a random point of its first period, and each
repeat comes up to `spread_ms` either way from a period after the one before, and with a `spread_ms`
never within 100 ms of the stall before, as the live relay places them; the models draw those points from the run's
seed, so a seed stalls at the same times on every run. `hold` blocks one hop for `ms` from the
script's `hold` step. The rig, the self replica's recorder and the live runner record a case with a
`hold` for the file's `after_hold_ms` past the end of its script, the player standing, so each sees
the catch-up whole. `sender_fps` is a weak sender's frame rates, `tier` and `distance_m` the
observer's, and `script` a key script of the file's `scripts` or `scenarios` (the rig's and the
recorder's own; a live run plays `s62` for it). `model_gap` says what the rig and the self replica
cannot model of a case; one that still runs is read with that limit, which the recorder writes into
the recording's `.meta.json`. A field the file does not define fails the parse.

A stall loses nothing: a packet on its way that would arrive meanwhile arrives as the stall ends, and one
sent meanwhile sets out then and takes its delay, as on the live relay. It lets them out one right behind
the other. A `hold` starts on command, as the live relay starts one: a packet that reached the relay
before it arrives when it is due, even inside it. An outage that loses packets is another fault, and no case has one. A script's step presses
`keys`, taps one (down for the file's `tap_ms`, which every layer reads), waits `ms`, plays steps `during` it, or moves the
player with `move_to`: to `x` metres east and `z` north of where it stood when the script began, at
one speed over `ms`, or at once when `ms` is 0. `start` is where a script that needs a place of its
own begins (world metres, `z` north).

A step with `until_farther_m` or `until_closer_m` lasts until the sender is that far from the observer,
or that close, for at most `max_ms`. The live runner puts the observer 12 m to the side of the sender's
way, so a sender that runs past it never comes closer than that: `until_closer_m` has to be larger.

`layers` names what a case is meant for: `ci` (the rig), `self-replica`, `live` (every live run) and
`on-request` (a live run that names it). `ci` is not yet coverage: the rig's cells run the networks `n0` to
`n4`, `long-path`, `n6` to `n10`, `weak-sender`, `drifting-sender`, `u150-up` and `gap-2s`, and their own
scenarios of the scripts' movements but `s62`, `j4p`, `aoi-exit`, `shuttle`, `shuttle-6`, `turn-stop`,
`cold-start`, `turn-into-jump`, `teleport-run` and `ledge`, and the tests of the spec run (below) play
`clean`, `wifi-spike`, `pause-1.0`, `pause-3.0` and, with `s62`, `n3`. Of every other `ci` case, CI
checks only that it maps to the link model or names its `model_gap`.

`references` are the recorded sessions the layers compare with: `local`, our own server on the measuring
machine, `production`, the same server behind the path to a deployed one, and `dcldev`, the deployed server
of dcl.dev itself. What the sessions of each measured is in `reference-<name>.json`. `path_ms` is the one-way
delay of the path those sessions ran over: half of the 135 ms round trip measured to the deployed server
before those of `production` ran, and of the 132.5 ms measured as the first of `dcldev` ran. It belongs
to the recordings: a round trip measured later does not change it, no case has it, and only a comparison
with that reference adds it. On `clean` the sessions lag the local ones by that round trip, within 2 ms for
`production` and 5 ms for `dcldev`. A window of 50 s or longer is measured without its first 25 s, which the
reference files give apart as `start_*`; the rig's tests measure a run the same way.

Some sessions were left out before a file was written, so its `dropped` does not name them: those sessions
whose sender began the case on a faster path that the server still remembered (but on `rate-up`, whose
sender connects over the open uplink before the case narrows it), and the first of a session's repeats of
a case whose repeats are all shorter than 30 s (`pause-1.0`), which the observer still draws at the delay
of the case before.

What a case is for, and what the player does in it, is its `about` in the file.

The moving platforms of the rig (`platform_ride`, `platform_walk`) have no case: keys move no platform.
A rig cell whose network or scenario is missing from the file fails.

A play of a case against the reference `production` or `dcldev` adds its `path_ms` to every hop, the observer's
resync requests included: past the client's own network on the way up, and ahead of it on the way down,
so it delays the stream but lengthens no hole (`LinkSpec::path_ms` in `crates/comms/src/link_sim.rs`).
The spec run takes the reference from `REPLICATION_SIM_REFERENCE`, the self replica from `/net_impair
<case> --reference production`; unset, it is `local`, with no path. Live sessions on a local server
with no path compare with `local`; on a deployed server the path is real and the tools add nothing.

Under a case the live tools play, the models also run what the live rig puts around its network, its
hosts:

- the sender's browser holds each input some milliseconds past its frame (`HostPath` in `link_sim.rs`);
- the WebTransport connection probes after a loss, and sends a lost reliable message again once the
  probes are acknowledged (`LinkSpec::webtransport`);
- the observer's web client takes a message in, and stamps it, a frame or two after it arrived
  (`Loopback::deliver` in `crates/avatar/src/self_replica/loopback.rs`);
- the observer's resync requests go up unstalled and without loss, for the live relay impairs only the
  way down.

Each names there what it was measured from. The models' own cases (`scenarios`) run without the hosts,
their resync requests up a hop of the downlink's conditions, as the rig's cells do. `/net_impair <case>
--hosts on|off` sets the hosts in the self replica, and a case played on a key script by
`REPLICATION_SIM_SCRIPT` runs them.

The `shuttle` script sprints 40 m back and forth at 10 m/s and `shuttle-6` covers 24 m at 6 m/s, both
turning every 4 s, so read their Δv split into the straight and after a turn: most of their samples lie
within 2 s of a turn. The engine zeroes the player's velocity at the end of each `shuttle-6` leg.

A rig cell names the case it takes its network from, runs it without the hosts, and fails when the
file has none of that name.
`cargo test -p avatar --lib -- link_cases` fails when a case the models should run does not map to the
link model. `/net_impair <case>` sets a case's network in the self replica,
so `self-replica.mjs --profiles` takes case names too, and serves the ghost at the case's `tier`. It refuses
the cases the self replica cannot run (a deployed realm, a wait for a distance), a case with a `hold` under
a script without the step (`--scenarios j4p` has it), and a single stall (`n4`, `gap-2s`) under a script
that stays in place.

## Reproducing the measurements

### The replication rig

```sh
cargo test -p avatar --lib replication_sim -- --nocapture --test-threads=1 > rig-after.txt
uv run local-harness/replication/rig-table.py rig-after.txt [--before rig-before.txt]
```

Each `cell` line is one scenario under one case's network, the worst of three runs at 60, 30
and 144 fps (`crates/avatar/src/replication_sim/cells.rs`), with the level of the observer's hop on the
scale of `n0` to `n10`: some bars hold only up to a level. The table gives the latency past the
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
only; the bad-network, gait and silence tests keep the shipped edges. The table gives
every measure with a bar, how many pairs, stops, jumps and turns they rest on, and some of the others,
over the cells and then cell by cell, with ✗ past a bar; a cell's line has all of its measures.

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

The spec run plays the cases of `cases.json` as the live tools play them: each hop's network, the key
script step by step as the live drivers press the keys, its length and its tier, at 60 observer frames
a second. The source moves as the movement scene moves a player under those keys, on a live client's
frame clock, with the scene's clips (`crates/avatar/src/replication_sim/source.rs`; the cells' own
scenarios keep turning and slowing at 20 m/s² on exact frames). A case with a hold is played twice over
on one connection and the second play is written, for live sessions repeat such a case and their
observer has measured the player's delay before the hold. A case the rig cannot play is printed with
the reason (`spec <case> | left out: …`), and a case's `model_gap` beside its runs. Each run is written
as `<case>__60fps_s<seed>.jsonl`:

```sh
REPLICATION_SIM_DUMP=rig-spec cargo test -p avatar --lib replication_sim::spec_run::tests::spec_run -- --ignored --exact --nocapture > rig-spec.txt
uv run local-harness/replication/replication_metrics.py rig-spec/u150-up__60fps_s*.jsonl --cell
```

The second command needs the shared metrics (`replication_metrics.py`,
https://github.com/decentraland/dcl-one/pull/5196).

`REPLICATION_SIM_CASES=clean,u150-up` runs only those cases; `REPLICATION_SIM_SEEDS` sets how many
seeds each runs (unset, 20, and 60 for `n3`: over ten, the spread between seeds alone can put a case
outside the agreement). `REPLICATION_SIM_SCRIPT=s62` plays that script in every case in place of its
own, as the live sessions played `n3` and `j30-both`. `REPLICATION_SIM_REFERENCE=production` adds the
path to a deployed server, to compare with the sessions over it. The looped cells repeat a one-off stall in
every play, so they are no stand-in for a case whose stall comes once or at random.

On `s62` the rig is held to the headed sessions of `reference-local.json`, with no path to a server on
either side, and of `reference-production.json` and `reference-dcldev.json`, over their paths: its jumps
and median position error on `clean`, and its lag on `clean` and, but for dcl.dev, `n3` (`cargo test -p avatar --lib -- the_rig_measures_as`).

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
   `decentraland.zone`, parcel 20,40: open, flat ground) and plays every cell, 4 conditions × 6
   scenarios. `--pulse` and `--cert` name the Pulse server the page connects to and its
   self-signed certificate's SHA-256 (`pulseServer`, `pulseCertificateHash`), as the live
   sessions do. The page asks before it takes either from a link; the recorder answers that gate
   for these two values and stops at any other. It writes one
   `<profile>__<scenario>.jsonl` recording and a `.meta.json` per cell, then `table.md`. `--dry-run` prints the cells and each
   scenario's timeline without a browser; `--headed` shows the window (keep it in front: a
   hidden page stops drawing). Two builds compare with
   `uv run local-harness/replication/self-replica-table.py sr-after --before sr-before`.

Scenarios (`--scenarios`) are the key scripts of `cases.json`, plain key input relative to the camera.
Without the option it plays the single manoeuvres: `startstop`, `reverse`, `turn90`, `zigzag`,
`turn-stop` and `cold-start`. `aoi-exit` waits for the observer at a distance, which the ghost never is, so
the recorder refuses it.

Conditions (`--profiles`, any `/net_impair` name); the default four:

| Profile | Network on each hop |
| --- | --- |
| `clean` | no delay, jitter or loss, under the live rig's hosts |
| `n1-nr` | 40 ms, jitter σ 5.8 ms that never reorders |
| `n2-nr` | 80 ms, jitter σ 23 ms that never reorders, 5 % reordered, 2 % lost in bursts of 3 |
| `n4-nr` | `n1-nr` with the ghost's downlink stalled for 500 ms, 2.0 s after the conditions are set; the recorder sets them again at the first sustained motion, so the stall lands in motion |

The twins (`-nr`) run without the hosts: `--impair '--hosts on'` puts them under every profile, and
`--impair '--hosts off'` takes them from `clean`.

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

To judge a change, record the same matrix on the build before it and print both with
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
