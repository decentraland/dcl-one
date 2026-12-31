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
when some have none) of the metrics every layer is compared by: the lag, the position P95 at that lag, Δv P50,
P95 and P99, and the jumps and holes a minute ([Comparing layers](#comparing-layers)).
`--playhead` prints instead the position error at the ghost's playhead and the share of frames extrapolated,
for which only a self replica's or a live recording carries the playhead. `--cells` adds one row per recording.

Compare none of these with the rig's `cell` lines: its `metrics.rs` keeps definitions of its own for its cells'
bars, a best shift by the median 3D distance and velocity changes on every frame, turns and stops included.

`--events` adds the movement's events: stops, turns and jumps, found on the player's path and measured on
the ghost at its playhead. It prints a summary row per recording (with `--before`, `before → after`) and
one row per event.

`--perception` adds the perception metrics M1–M13 with their bars, which [Sources](#sources) traces to
their studies. Each column is one edges mode (`/remote_playback edges`, from the recording's `playback`),
so `shared` and `two-piece` stand side by side, whether one run switches mode or `--before` holds the
other mode's run. A value past its bar is marked ✗ at the network levels the bar holds at.

`--help` defines each event's numbers and each metric, with its bar and the frames it reads.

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
format (`replication_metrics.py --help` lists the fields a live pair needs), the table measures A as B
draws it, and `replication_metrics.py` reads the same two files from a dir:

```sh
uv run local-harness/replication/self-replica-table.py --live a.jsonl b.jsonl --events --merged-out live-after.jsonl
```

It prints the self replica's numbers with B's receiver delay and the playhead's fitted offset from
A's clock (`Live offset`), and warns when that fit sits at a bound of its range or had too few moving
frames. The merged file reads as one recording later: compare two runs with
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
  (`replication_metrics.py --cell`) by the tolerances and run counts in
  [Comparing layers](#comparing-layers). A smaller difference is noise.

Not adopted, because the reference is a headed observer and samples use the frame's own clock:
render-free clients as the reference, and the time the console returns a sample as its frame clock.

### Comparing layers

`replication_metrics.py` reads the recordings of every layer with one set of definitions:

```sh
uv run local-harness/replication/replication_metrics.py <live trace dir | live pair dir | recording.jsonl | matrix dir>... [--csv layers.csv] [--cell]
```

It prints a row per window, and with `--cell` all of them pooled as one cell. `--help` defines the inputs, the
windows and every metric. To read a row:

- A window of 50 s or more is measured in two parts. The `start_` metrics tell how a remote player looks in
  its first 25 s, while the server still learns the sender's scene files; every other metric covers the rest.
- An empty value (`null`) is no measurement, never a 0, as when no frame records the field or the lag's fit ends
  at the edge of its search.
- Time in which the observer did not draw the player is left out of every metric and reported as `undrawn_share`.
- A stop needs about 2.2 s of standing after it to read its overshoot; one with less counts in `stops_cut`.
- An observer with fewer frames over 20 ms, as a headless one, jumps less on lossy links with little jitter:
  compare `b_frames20_runs` beside the jumps.

Write a reference from headed two-client runs, then test a layer's runs of the same cases against it:

```sh
uv run local-harness/replication/replication_metrics.py <headed run>... --min-fps 58 --write-reference reference.json --sha client=<sha> --sha server=<sha>
uv run local-harness/replication/replication_metrics.py <layer's run>... --min-fps 58 --reference reference.json
```

The check prints a line per case and metric, with `why` where it does not decide. It exits 0 when the layer
agrees, 1 when a metric disagrees, 3 when something could not be judged and 2 when a file could not be read;
`--help` lists the causes of each. The tolerances are the `AGREE` table in the script, each beside the spread of
headed runs it comes from. A metric decides with five runs on each side, or ten for the longest hole and, on
`n3`, `dl-burst` and `mobile-4g-both`, for the jumps and Δv P99. Even two pools of ten headed runs differ in jumps
there by up to 36 to 52 % (95th percentile, bootstrap), past the tolerance of 20 %: read one failure there beside
the other metrics, or record more runs. A start needs five runs on a new Pulse session, and reads `too little live
data` where the reference has fewer.

A 0 judges the ghost while the player moves, on the motion the observer drew without a hitch. It does not cover:

- the ghost while the player stands, and a speed ripple that repeats every 0.1 s or a whole fraction of it, which
  cancels in Δv and the jumps (M8 and M3 of the self-replica table's `--perception` read them, from a recording or
  a live pair, not a live trace);
- a player missing for 0.1 s or less at a time, however often: it counts as drawn;
- a player missing for longer in a few runs, after the start or in a start that is not judged, while the time undrawn
  stays within 0.2 % of all runs together: about 0.5 s in one of five runs of 58 s;
- a jump of the ghost near the player's turn, start or stop, which Δv and the jumps leave out, unless it is recorded
  as a correction or lasts long enough to move position P95 (M1 of `--perception` reads Δv around these events). A
  run past the stop fails only when about half of the runs or more have it, and backward steps only by their number
  a minute, whatever their length;
- a pause's own metrics worse in fewer than half of the runs, since they are judged by their median;
- a ghost drawn far off for a second or two in a few runs: position P95 and Δv P99 are percentiles over all runs,
  and jumps and corrections count episodes, whatever their size;
- height, facing and animation: only horizontal positions are read;
- the observer's frame rate: `hitch_share`, `steady_s` and `b_fps`, printed without `--reference`, say how much
  motion was left out, and `--min-fps` leaves slow observers out;
- a lag drawn later in fewer than half of the runs, since the lag is judged by their median;
- a run whose player stopped moving early while the recording ran on: only the window's length is compared;
- corrections and band changes diluted by a longer stand, since their minutes count standing time;
- outside the pauses, a freeze of several seconds in a minority of runs where the reference has holes of its own:
  a hole of 0.3 s or more counts once however long, and holds are not compared.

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
`tooling/tests/test_bevy_replication_metrics.py` measures one trajectory alike from a live trace, a live pair and
a recording, puts known disturbances in the metrics they belong to, writes and checks a reference file, and
checks each tolerance of `AGREE` at its edge.
