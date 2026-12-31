# Measuring remote avatar playback

How another player's movement looks on this client, measured three ways: the replication rig
(headless, in `cargo test`), the self replica (the local player against its ghost in a running
web client) and two live sessions through a deployed Pulse server.

| File | What it does |
| --- | --- |
| `rig-table.py` | Sums the rig's `cell` lines into its summary table, or sets two runs' perception measures side by side |
| `self-replica.mjs` | Plays scripted movements under `/net_impair` conditions in the web client, recording each with `/self_replica` |
| `self-replica-table.py` | Turns those recordings, or a live pair's, into the self-replica table, its events and the perception metrics |
| `replication_metrics.py` | The one set of metric definitions every layer is compared by, read from live traces, live pairs and self-replica recordings alike; writes and checks the reference file |

The Python scripts run with [uv](https://docs.astral.sh/uv/) (`uv run <script>`), which installs
numpy for the table on first use. The recorder needs Node 24 and Chrome; it drives the page through
`../web-driver/driver.mjs`. Commands below run from `rendering/bevy-explorer/source`.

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
   node local-harness/replication/self-replica.mjs --out sr-after
   ```

   It opens the page in preview (`?preview`) and signs in a guest (`?guest=1`) on the
   Locomotion Track (world `sdk7testscenes.dcl.eth` on
   `decentraland.zone`, parcel 20,40: open, flat ground) and plays every cell, 4 conditions × 6
   scenarios. It writes one `<profile>__<scenario>.jsonl`
   recording and a `.meta.json` per cell, then `table.md`. `--dry-run` prints the cells and each
   scenario's timeline without a browser; `--headed` shows the window (keep it in front: a
   hidden page stops drawing). Two builds compare with
   `uv run local-harness/replication/self-replica-table.py sr-after --before sr-before`.

Scenarios (`--scenarios`), each plain key input relative to the camera, with a stand at both ends:

| Scenario | Movement |
| --- | --- |
| `startstop` | jog bursts of 1.2 s with pauses of 0.15, 0.3, 0.6, 1.5, 0.15 and 0.3 s, then walk bursts with pauses of 0.3 and 0.6 s |
| `reverse` | W 2 s, S 2 s, W 2 s (180° turns on the move); stop; W 1.5 s, S 0.6 s, W 1.5 s |
| `turn90` | W 2 s, D 2 s, W 1.5 s (90° turns on the run); stop; W 1.5 s, A 1.5 s |
| `zigzag` | W held with A and D swapped every 0.7 s for 5 s; stop; every 0.35 s for 3 s |
| `turn-stop` | a stop right after a 90° turn, right after a reversal and right after a diagonal |
| `cold-start` | stand 8 s with the ghost joined, jog 3 s, stand 6 s, jog 3 s |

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

The table gives, per condition, the median over the scenarios (with how many have a value, as `300 (1/3)`,
when some have none) of the reference metrics, the ones
`replication_metrics.py` computes for every layer (its docstring defines them):

- **Lag**, ms: the one shift of the player's path closest on average to the ghost while the player
  moves, found in 1/60 s steps and then fitted between the neighbouring steps, so a change of less
  than a frame shows.
- **Position P95 at the lag**, cm: the distance between the ghost and the player's path at that
  shift, which includes the drift of the receiver's delay around it.
- **Δv P50, P95 and P99 steady**, m/s: the change of horizontal velocity over 0.1 s, less the
  player's own, on the player's steady motion, leaving out the observer's own frame hitches. One or
  two episodes decide a run's P99; the P50 and P95 hold steadier.
- **Jumps > 0.4 m/s per min** of that steady motion, and **Holes ≥ 0.3 s per min**: runs of frames
  played past the newest state while the player runs.

`--playhead` prints instead the two numbers that need the ghost's playhead, which only a self replica's
or a live recording carries:

- **E P95**, the position error at the ghost's playhead, cm: the horizontal distance between the
  ghost and where the player was at the time the ghost plays.
- **Extrapolating**, % of moving frames: frames played past the newest received state, over the
  frames where the player or the ghost moves (a standing player sends nothing).

The rig's `metrics.rs` keeps definitions of its own for its cells' bars: its best shift takes the
smallest median 3D distance, and its `velocity_jump`, which `--perception` M1 shares, reads
velocities over 0.05 s on every frame, turns and stops included. Compare neither with the numbers
above. On the recordings the tests hold:

| Recording | Lag: best shift → shared, ms | Δv P99: every frame → steady, m/s |
| --- | --- | --- |
| `clean__reverse` (a self replica) | 212 → 213 | 0.86 → 0.37 |
| `clean`, median of the synthetic matrix | 129 → 128 | 5.00 → 3.88 |
| `n2-nr`, median of the synthetic matrix | 309 → 306 | 4.66 → 3.40 |

`self-replica-table.py --help` gives the exact definitions; the frames it leaves out around teleports are
those of the playhead's numbers, the events and the perception metrics, not of the shared metrics above.
`--cells` adds one row per recording.

To compare layers, read every recording with the same definitions:

```sh
uv run local-harness/replication/replication_metrics.py <live trace dir | live pair dir | recording.jsonl | matrix dir>... --csv layers.csv
```

A live trace dir holds the two clients' `a.jsonl` and `b.jsonl` and `meta.json` from a measurement
build. A live pair dir holds the two clients' recordings, `a.jsonl` by the one that moves and
`b.jsonl` by the one that watches, and may hold a `meta.json` whose marks split the run by case. The
script's docstring lists the fields it reads.

A window of 50 s or more is measured in two parts: its first 25 s, the start, and the rest, the steady
part that every metric without a `start_` prefix reads. A case starts on a new Pulse session of the
sender, which registers each scene file, a clip or a step's sound, as it first plays it. A registration
that arrives after the input that names it makes the server send the player's last position again under
a later time, and the observer draws a stop and a dash. By 25 s of `s62` the files of its jog and its run
are registered, and from there on a case jumps as often on a new session as on an older one. The 25 s
count from the window's start: 26 s into a recording on its own, 25 s after the mark of a live run's case
that follows another. The
`start_` metrics tell how a remote player looks in its first seconds. An observer that stays connected across a
case with a longer delay still draws the player with that delay as the next case opens, and its delay glides to the
case's own for seconds: a run whose observer opens the case with the player in the other band gives no start,
also with `--new-session`, but for a run of the rig, whose observer connects anew. A delay left over within one
band still counts as the case's own start.
The `start_` metrics are compared only over runs known to have played the case on a new session: a live run whose
`meta.json` records a new flow of the sender for the case (the live runner's `cases[].flows`), a run of the rig,
or any run with `--new-session`, and decide with five of those on each side. A start whose reference has fewer
than five reads `too little live data` (with `live_runs`, how many it has) instead of a pass or a failure; the case
and its window stay as they are. With fewer on the layer's side alone they decide nothing either.
A shorter window, as a pause's, is measured whole. Where
a case is measured in two parts, a run too short for that is left out and named, as one that stopped early.

The lag is searched up to 0.9 s. A fit that ends there, or at 0 as when two wall clocks disagree, is no
measurement: the lag and every
metric read at it are then left empty. One fresh frame inside a stall leaves it one hole when either side of
it lasts 0.3 s or more; a joined hole joins no third, so that states arriving at their rate, each drawn on one
frame, make no one long hole. The observer may stay past the newest state through the player's turn or stand:
the player's running again within such a stall adds to its hole after a turn, and after a stand is a hole
of its own. A hole of 0.75 s or more is a hold, a link that delivers
nothing while the player runs on: the lag is fitted outside it and the catch-up after it, and the row
adds how long the ghost froze (`freeze_s`), how fast it was drawn after the release (`rel_peak`,
`rel_dv_max`), how long it ran faster than the player (`rel_fast_s`), how late it arrived
(`rel_late_s`) and how far it ran back or past (`rel_back_cm`, `rel_over_cm`). Several holds in one
run count each, one ending where the next starts; a hold with time undrawn in it gives none of those
numbers. A hold sets its corrections and tier changes off once, so they are also counted per hold
(`corr025_per_hold`, `tier_per_hold`), which no length of the recording changes.

A stop's overshoot is read over 0.8 s after it, inside a window that ends 1 s before the recording:
a recording needs about 2.2 s of standing after its last stop (more at a lag past 0.2 s), or that stop
counts in `stops_cut`, and `--write-reference` names the cases that have one. Where either side has such a
stop, a stop overshoot is undecided unless it disagrees with every cut run at the value most in its favour (at
least what that run's stops read, 0 without one, and at most without limit). The player moving again within
those 0.8 s ends the reading 0.1 s before it does.

Time in which the observer rendered frames without drawing the player, to the end of its recording and from
5 s after both record, is left out of every metric and reported as `undrawn_share`. A metric whose field no frame records, as corrections in a recording
without them, has no value (`null`) rather than 0.

Each row also splits Δv by what the player did last within 3 s: `straight`, `after_stop` (moving
again after standing for 0.2 s or more) and `after_turn` (heading changed by more than 20° within
0.4 s, a reversal through zero speed included), with each part's P50, P95, P99 and seconds, so a
tail that follows reversals reads apart from the noise of straight runs.

`--cell` also prints the inputs as one cell, one case on one layer over its runs. A cell pools the
runs: a percentile is taken over every run's points and a rate over every run's minutes, because on
one run of about 20 s of steady motion one or two episodes decide Δv P99, and correction tails decide
position P95. Beside each pooled value stands the median of the runs' own (`<metric>_med`). A stop
overshoot is either a few centimetres or a rare episode of 20 cm or more, so a cell gives the median
of the runs' largest overshoot and the share of runs past 20 cm. Each run's share of observer frames
longer than 20 ms (`b_frames20_runs`) stands beside them: frames the 25 ms hitch rule keeps still let
the observer draw past the newest state more often, so on lossy links with little jitter that share
moves the jumps and Δv P99. A headless observer draws fewer such frames than a headed one, so its jumps
on those links compare with a wider tolerance.

`agree(layer, headed, case, shift, layer_name=...)` in the script tests a layer's cell against the headed
two-client reference of the same case and build. Its thresholds, the `AGREE` table, come from the
reference's run-to-run spread: each floor is the noise of the quietest case or the metric's quantum,
and each fraction lies just above the worst noise of the median over the cases. Position is held to the
spread of the case's own reference runs: s is the standard deviation of their own values, n how many
have one and m how many of the layer's runs do. A cell of m runs, pooled, falls by chance within
2.5 s √(1/m + 1/n) of the reference's P50 and 3 s √(1/m + 1/n) of its P95 on every case of three live
references but one (bootstrapped for m = 5 and 20, at the 95th percentile), where a fraction of the
value was tighter than a lossy link's spread and looser than a clean one's. When one reference run holds
most of s (without it s is under half) and the verdict with it differs from the one on the spread and
the pooled value without it, the metric is left undecided and names that run: a broken run and a link whose tail one run of a few
catches look alike there, and only more runs tell them apart.

| Metric | Compared | Agrees when the difference is at most |
|---|---|---|
| Δv P99 steady | pooled | max(1.4 m/s, 30 %); 45 % on `wifi-spike` and `dl-burst`, where a few loss episodes make it |
| Jumps per min | pooled | max(8, 20 %); a headless observer's on `n3` and `dl-burst`, max(8, 35 %) |
| Position P95 | pooled | max(1.4 cm, 3 s √(1/m + 1/n)), on every case |
| Position P50 | pooled | max(0.3 cm, 2.5 s √(1/m + 1/n)), on every case |
| Lag | median of runs | 17 ms, after the layer's constant shift when one is given; `--lag-shift fit` takes the median of its differences over cases |
| Holes ≥ 0.3 s per min | pooled | 0 if the reference has none, else max(2.5, 45 %); max(4, 70 %) on `n3` |
| Longest hole | median of runs | max(80 ms, 45 %), deciding only with ten runs on each side |
| Stop overshoot | median of runs | max(4 cm, 50 %); only reported on `n3` and `mobile-4g-both`, where it is bimodal |
| Runs overshooting > 20 cm | share | 50 points, also where the reference has none: one run of five moves the share by 20 |
| Back steps per min | pooled | max(5, 50 %) |
| Straight back steps per min, while the player keeps 0.5 m/s or more, a slow ride on a platform included | pooled | max(1, 50 %) |
| Longest back step | median of runs | only reported |
| Corrections > 0.25 m per min | pooled | max(2.5, 30 %); 50 % on `n3` |
| Tier changes per min | pooled | max(4, 35 %) |
| On the `pause-*` cases of 1 s or more, in place of the two rates above: | | |
| Corrections, tier changes per hold | pooled | max(0.5, 30 %) |
| Freeze | median of runs | max(0.1 s, 5 %) |
| Peak speed after the release | median of runs | max(1 m/s, 10 %); only reported on `pause-3.0` |
| Largest Δv after the release | median of runs | max(1.5 m/s, 15 %); only reported on `pause-3.0` |
| Time drawn faster than the player | median of runs | max(0.1 s, 10 %) |
| Arrival after the player stopped | median of runs | max(0.1 s, 10 %) |
| Run back after the release | median of runs | max(5 cm, 50 %); 80 % on `pause-3.0` |
| Run past the player's farthest point | median of runs | max(4 cm, 50 %) |
| Share of time undrawn | pooled | 0.2 points |
| Pulse resyncs per run | median of runs | max(2, 30 %) |
| Disconnect share (binary outcomes) | share | exactly equal |
| On the start, the first 25 s of a window of 50 s or more: | | |
| Jumps per min | pooled | max(16, 55 %) |
| Δv P99 steady | pooled | max(1.5 m/s, 45 %); only reported on `home-wifi-both` |
| Position P95 | pooled | max(2.3 cm, 3 s √(1/m + 1/n)) over the runs on a new session, on every case |
| Lag | median of runs | 17 ms, as above; only reported on `bloat-up` |
| Back steps per min | pooled | max(7, 50 %) |
| Largest stop overshoot | median of runs | max(4 cm, 50 %); only reported on `bloat-up` and `mobile-4g-both` |
| Holes of 0.3 s or more per min | pooled | max(3.5, 80 %); only reported on `bloat-up` |
| Corrections past 0.25 m per min | pooled | max(4, 70 %) |
| Band changes per min | pooled | max(5, 35 %) |
| Share of time undrawn | pooled | 0.2 points |
| With fewer than five headed runs on a new session | | `too little live data`, never a pass or a failure |

The steady part of `s62` is 31 s, so on `n3`, `dl-burst` and `mobile-4g-both`, where a few loss episodes
decide them, the jumps and Δv P99 need ten runs on each side. Even then two pools of ten headed runs differ in
jumps by up to 36 to 52 % (95th percentile, bootstrap), past the tolerance of 20 %: read one failure there
beside the other metrics, or record more runs.

Percentages are of the reference's value. A comparison counts only with at least five runs on each
side that have a value of the metric (ten for the longest hole, whose median of five runs one lossy run
moves, and for the jumps and Δv P99 on `n3`, `dl-burst` and `mobile-4g-both`); with fewer, `agree` reports how it would stand without deciding. A layer with enough runs, more of
whose repeats or holds lack a value than of the reference's, does not agree. Resyncs and disconnects
come from the session, not the recordings, so the caller adds them to a cell (`cell(raws, extra)`).

The reference is a JSON file with one cell per case: its values, the spread of the runs' own, the
number of runs, the builds it was recorded on, the length of the start (`warmup_s`) and of the shortest
window that has one (`start_window_s`); a file with others is refused. Write it from the headed runs, then test a layer's
runs of the same cases against it:

```sh
uv run local-harness/replication/replication_metrics.py <headed run>... --min-fps 58 --write-reference reference.json --sha client=<sha> --sha server=<sha>
uv run local-harness/replication/replication_metrics.py <layer's run>... --min-fps 58 --reference reference.json
```

A run's case is its mark's label up to `#`, or without marks the file name up to `__`; the rest of the
name, but a trailing `_s<seed>`, must be the same in each recording of a case, so a self replica's
scenarios of one condition (`clean__reverse`, `clean__stops`) are refused as repeats of one case. Where a case's
repeats in one input are all shorter than 30 s, a pause's, and others follow the first (`#0`), only the time undrawn
of that first one counts: an observer connected since the case before still draws it at the delay that case left. The check prints
a line per case and metric and exits 1 when a metric disagrees or more of the layer's repeats or holds lack it, and 3
when a case is not in the reference, is played otherwise than there, has a metric that would fail but too
few runs to decide it, or has too few runs to decide any
metric, when one reference run holding most of the spread leaves position after the start undecided, when the reference
lacks a value the layer has or neither side has a lag, when an input gave no window to measure or stopped
early (under 80 % of the reference runs' length, 40 % on a pause, or fewer repeats of its case than
the reference's run with the most), when the runs' windows fall on both sides of 30 s (position
leaves out the first 8 s only of a window that long, so it is not compared), or when a case of the
reference has no input (`--subset` allows that). An input it cannot read exits 2, and so does a reference in
another format: write that one again from its recordings. It allows no constant lag
shift unless `--lag-shift` gives one. The docstring describes the file and the other options.

A 0 judges the ghost while the player moves, on the motion the observer drew without a hitch. It says
nothing of what the ghost does while the player stands: M8 of the self-replica table's `--perception`
reads that from a recording or a live pair. Nor does the observer's frame rate decide anything:
`hitch_share`, `steady_s` and `b_fps` say how much motion was left out (run the inputs once without
`--reference` to see them), and `--min-fps` leaves slow observers out of the check as it does of the
reference. The lag is judged by the runs' median, so fewer than half of them can be drawn later without
a failure. Not detected yet, since the reference would need to keep more: a run whose player stopped
moving early while the recording ran on is judged on the motion it has (only the window's length is
compared); corrections and band changes a minute count standing time too, so a longer stand dilutes
them; and outside the pauses a freeze of several seconds in a minority of runs passes where the
reference has holes of its own (a hole over 0.3 s counts once, however long, and the number of holds
is not compared). Nor is a speed ripple that repeats with the states (every 0.1 s, or a whole fraction
of it): it cancels in the velocity change and the jumps, which are read over 0.1 s. M3 of the
self-replica table's `--perception` shows it, from a recording or a live pair.

`--events` adds the movement's events, found on the player's path and measured on the ghost at its
playhead, each defined exactly in `--help`:

- **Stops**: the player from at least 1 m/s to standing. Overrun (how far, cm, and how long more
  than 5 cm, ms, the ghost runs past the stop point), return (how far it comes back) and settle
  (from the playhead reaching the stop to the ghost staying within 5 cm of it).
- **Turns**: the player's facing turning faster than 90°/s. Yaw overshoot past the final facing,
  yaw lag (when the ghost's facing crosses the turn's middle, less when the player's does, on the
  playhead) and the largest position error during the turn. A turn is `not made` when the ghost's
  facing never crosses that middle the way the player turns.
- **Jumps**: each take-off of the player, a jump or an air jump: its climb grows upward by more
  than 2 m/s from one frame to the next, as the rig's take-off, and the climb leaves the ground
  (`grounded` false, the feet more than 0.2 m up), so a step up a stair is none. A jump runs up to
  the next take-off or 0.2 s past the landing. Apex error (the ghost's highest point less the
  player's, cm, below zero when lower) and apex time error (ms).

It prints a summary row per recording (with `--before`, `before → after`) and one row per event.
Stops also give the ghost's fastest speed back (`v_back`) and, once it has settled, how often it
moves and how far it drifts beyond the player's own drift; jumps give the take-off's lag, the dip under
it and the ghost's gravity against the player's. The ghost's gravity is fitted on the observer's
clock, so a ghost that plays the arc slower than the player shows a lower gravity.

`--perception` adds the perception metrics M1–M13 with their bars. Each column is one edges
mode (`/remote_playback edges`, from the recording's `playback`), so `shared` and `two-piece` stand
side by side, whether one run switches mode or `--before` holds the other mode's run. The first
second of the ghost (and after a gap or a hard reset) is measured apart from the steady frames,
and the steady frames split into smooth motion, the windows around take-offs, landings,
starts, stops, turns and impulses, and the other moving frames (a curve, a slow change of speed, a jump's flight). A value past its bar is marked ✗ at the network levels the bar
holds at. `--help` defines each row.

| Metric | What it measures | Bar |
| --- | --- | --- |
| M1 | Δv over 0.1 s, off the player's own: smooth, other moving, events, start | P99 ≤ 0.4 m/s |
| M2 | episodes of Δv above 0.13 and 0.4 m/s per second of smooth motion | < 0.5/s; 0/s |
| M3 | the ghost's speed swing over 1 s of smooth motion, and its share at 10 Hz | ≤ 12 % (strict 5 %) |
| M4 | the velocities through a 40 ms low-pass, as the eye smooths them | max ≤ 0.4 m/s |
| M5 | the receiver's pairs | n/a: needs the receiver's per-pair class, step and arrival times |
| M6 | stops: overshoot, return, `v_back`, settle, unsettled | ≤ 5 cm; ≤ 5 cm (2); ≤ 0.4 m/s; unsettled 0 at N0–N2 |
| M7 | take-off lag, dip, gravity ratio, `peak_cm` | ≤ 1 frame; ≤ 1 cm; 0.92–1.30 |
| M8 | backward, freeze ≥ 100 ms, ghost_move, rest drift, ghost steps over 2 m no teleport explains | 0 at N0–N2 |
| M9 | heading off by > 45°, turns not made, yaw overshoot and lag, corner cut E⊥ | 0 at N0–N1; 0; ≤ 5°; ≤ 30 ms |
| M10 | rate change per frame, tempo C3 P1/P99, hard resets | 0.90–1.06 |
| M11 | sideways speed of the ghost and the player; foot slip | comparative; slip n/a: needs each clip's stride |
| M12 | LDLJ and SPARC of smooth motion, player against ghost | comparative |
| M13 | position error at the playhead, horizontal and vertical apart | P95 ≤ 10 cm at N0–N1 |

The dip assumes a level floor, as the recordings carry no floor height.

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

When each client records its own player and the other player as it draws it, in the self replica's
format with the wall clock (`wz`, `wallAtZero`) and the wallets (`wallet`, `peer`, `ghost.wallet`)
that `replication_metrics.py --help` lists, the table measures A as B draws it. Its tests split a self
replica's recording into such a pair. `replication_metrics.py` reads the same two files from a dir.

```sh
uv run local-harness/replication/self-replica-table.py --live a.jsonl b.jsonl --events --merged-out live-after.jsonl
```

It merges the two on the wall clock (A's `player`, B's `ghost` of A's wallet, on A's clock; A's
recording must name its wallet) and prints the self replica's numbers with B's receiver delay
(P50 of the delay it holds for A). The observer does not know when A sent each state, so the
playhead's offset from A's clock is fitted within 0..400 ms and printed (`Live offset`); the script
warns when the fit sits at a bound of that range or, with too few moving frames, falls back to
200 ms. The merged file reads as one recording later: compare two runs with
`--before live-before.jsonl`, or read B as A draws it with `--live b.jsonl a.jsonl`.

The fitted offset also takes up a ghost drawn a constant time late, so a live pair's E P95 does not
compare with a self replica's; compare live pairs with live pairs.

Run both clients on one machine, so both recordings read one wall clock. Between machines, any skew
of their clocks adds to the lag, and to E P95 once the offset's fit reaches a bound.

To compare two builds live, run both arms alike, so that only the change differs between them:

- **One server for both arms.** For a client change, both arms join one server. If the change
  also touches the server, that is the PR's server, and the main arm's client, which does not send
  what the PR adds, exercises the server's compatibility path. For a server change, run one client
  build against both servers.
- **An exact pair of CI builds.** Both arms come from the CI builds of a main commit and of the PR
  head based on it (their merge base is that main commit), servers included. A debug build of a
  working tree, or a measurement commit on one arm only, adds a difference of its own.
- **Bandwidth from a packet capture.** For any change to what goes on the wire, pass both clients
  through a relay to the server, capture the packets on its client-facing sockets and count IP
  lengths, so headers, framing and control packets count. Check each window's byte totals against
  the relay's own counters before giving the sender's upload and the observer's download per arm.
- **Native ENet as one cell.** The web client connects over WebTransport; run one cell with two
  native clients over ENet as well, as the desktop client ships too.
- **At least five boots per arm, alternating.** Start a fresh pair of clients for each run,
  alternating the arms (main, PR, main, PR, …), and compare the arms' pooled cells
  (`replication_metrics.py --cell`) by the `AGREE` thresholds in "The self replica" above.

Not adopted, because the reference is a headed observer and samples use the frame's own clock:
render-free clients as the reference, and the time the console returns a sample as its frame clock.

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

The self-test checks the lag and the playhead numbers on synthetic recordings (a ghost that plays the
player exactly reads the lag at its delay and no error), finds the events of a recording with one stop, turn and
jump, and merges back a live pair split from one recording; the dry run checks the options and the
timelines. `tooling/tests/test_bevy_self_replica_table.py` runs the self-test, measures each event
and perception metric on recordings with known errors, and holds the table of a fixed self-replica
matrix to the same bytes, so the other options cannot move the self replica's numbers.
`tooling/tests/test_bevy_replication_metrics.py` measures a live trace, a live pair and a recording of
one trajectory alike, reads the lag of a link held for 2 s, writes and checks a reference file, fits a known delay to the millisecond, puts a known disturbance in the right part
of Δv and a disturbed start in the `start_` metrics alone, and checks each threshold of `AGREE` at its edge.

A live comparison of two builds decides only with at least five alternating boots per arm, ten for the jumps
and Δv P99 on `n3`, `dl-burst` and `mobile-4g-both`. The
arms differ when their pooled cells differ by more than the reference's run-to-run spread, as the
`AGREE` table in "The self replica" sets it for Δv P99 steady, position P95 and the lag. A smaller
difference is noise; Δv P50 and P95, which single episodes move less, stand beside it.
