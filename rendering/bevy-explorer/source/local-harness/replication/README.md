# Measuring remote avatar playback

How another player's movement looks on this client, measured three ways: the replication rig
(headless, in `cargo test`), the self replica (the local player against its ghost in a running
web client) and two live sessions through a deployed Pulse server.

| File | What it does |
| --- | --- |
| `rig-table.py` | Sums the rig's `cell` lines into its summary table, or sets two runs' perception measures side by side |
| `self-replica.mjs` | Plays scripted movements under `/net_impair` conditions in the web client, recording each with `/self_replica` |
| `self-replica-table.py` | Turns those recordings, or a live pair's, into the self-replica table, its events and the perception metrics |

Both Python scripts run with [uv](https://docs.astral.sh/uv/) (`uv run <script>`), which installs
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
that `self-replica-table.py --help` lists, the table measures A as B draws it. Its tests split a self
replica's recording into such a pair.

```sh
uv run local-harness/replication/self-replica-table.py --live a.jsonl b.jsonl --events --merged-out live-after.jsonl
```

It merges the two on the wall clock (A's `player`, B's `ghost` of A's wallet, on A's clock; A's
recording must name its wallet) and prints the self replica's four numbers with B's receiver delay
(P50 of the delay it holds for A). The observer does not know when A sent each state, so the
playhead's offset from A's clock is fitted within 0..400 ms and printed (`Live offset`); the script
warns when the fit sits at a bound of that range or, with too few moving frames, falls back to
200 ms. The merged file reads as one recording later: compare two runs with
`--before live-before.jsonl`, or read B as A draws it with `--live b.jsonl a.jsonl`.

The fitted offset also takes up a ghost drawn a constant time late, so a live pair's E P95 does not
compare with a self replica's; compare live pairs with live pairs.

Run both clients on one machine, so both recordings read one wall clock. Between machines, any skew
of their clocks adds to L, and to E P95 once the offset's fit reaches a bound.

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
exactly reads L at its delay and no error), finds the events of a recording with one stop, turn and
jump, and merges back a live pair split from one recording; the dry run checks the options and the
timelines. `tooling/tests/test_bevy_self_replica_table.py` runs the self-test, measures each event
and perception metric on recordings with known errors, and holds the table of a fixed self-replica
matrix to the same bytes, so the other options cannot move the self replica's numbers.
