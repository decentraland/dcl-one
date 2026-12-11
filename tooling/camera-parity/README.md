# Camera parity

Records the player camera in the Bevy Explorer and in unity-explorer under the same scripted
pointer motion and running, and compares the two: how fast each level turns per unit of pointer
motion, how the turn eases in and out, how the pitch slows into the end of its range, and how the
field of view widens while running.

Both clients record with their movement trace recorders, which exist only in measurement builds:
`/movement_trace` in the Bevy measurement build of this branch, and the locomotion recorder of
unity-explorer's measurement draft decentraland/unity-explorer#10772 (https://github.com/decentraland/unity-explorer/pull/10772, branch `feat/camera-measurement`, based on decentraland/unity-explorer#10652). The format both
write is [trace-format.md](trace-format.md).

| Path | What it is |
|---|---|
| `trace-format.md` | Scenario and trace format, camera keys included |
| `scenarios/look/` | Pointer motion at rest: steps of constant motion across and up and down, and the pitch driven slowly into both ends of its range |
| `scenarios/fov/` | Running held and released, run to jog, and a glide while running |
| `unity/run-suite.mjs`, `unity/mcp.sh` | Records a suite on a running unity-explorer through its MCP server |
| `bevy/run-suite.mjs`, `bevy/session.mjs` | Records a suite on the web client through the repository's web driver; a long-lived session for probing |
| `analyze/camera_parity.py` | Measures each trace, pairs the clients and judges the differences; holds the Bevy camera model that replays and extrapolates Bevy traces |
| `bars.json` | The accepted bars for the differences, and the noise rule's factor |

## Requirements

- Node 24 and Chrome for the Bevy runs (the drivers use Node's built-ins and
  `rendering/bevy-explorer/source/local-harness/web-driver`; nothing to install).
- [uv](https://docs.astral.sh/uv/) for the analyzer (standard library only).
- Windows for unity-explorer's standalone build.

Every run happens on the Locomotion Track scene (base parcel 20,40) of the
`sdk7testscenes.dcl.eth` world on the zone environment, spawn `64,0,52` facing north. A run
directory holds `<level>/<client>/<scenario>__fps<N>__r<k>.jsonl`, `level` one of `first`, `third`,
`drone`. Play both suites at all three levels: in the drone the field of view stays at 70°, which
the `fov` suite checks. Pairs are made by level, scenario and frame rate, so record the same frame
rates in both clients: 60 first, then 30 and 144 (`--fps 30,60,144`).

## 1. unity-explorer

Get the Windows build of decentraland/unity-explorer#10772: the pull request builds on GitHub Actions with
the `force-build` label, and the build's artifact is `Decentraland_windows64`
(`gh run download <run id> -R decentraland/unity-explorer -n Decentraland_windows64`). Start it with
the debug tools and the MCP server, in a window:

```sh
Decentraland.exe --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40 --windowed-mode --resolution 1920x1080
```

The MCP server listens on `127.0.0.1:8123`. Once the player stands on the track:

```sh
node tooling/camera-parity/unity/run-suite.mjs --suite look --out <run> --levels first,third,drone --fps 60
node tooling/camera-parity/unity/run-suite.mjs --suite fov --out <run> --levels first,third,drone --fps 60
```

The recorder takes each scenario's frame rate, so the driver writes the suite once per rate under
`<run>/.suites/`. It sets the camera level with `set_camera_mode`, starts `run_locomotion_suite`
and waits on `get_locomotion_status`; it never cancels a suite it did not start
(`bash tooling/camera-parity/unity/mcp.sh tools/call '{"name":"cancel_locomotion_suite","arguments":{}}'`
does). Reference runs use the standalone build and real frame times (`--dt real`, the default);
the Editor does not reach 60 fps of real time.

## 2. Bevy Explorer (web)

Build and serve this branch's web client (`rendering/bevy-explorer/source/readme.md`, "Web
client"): `just wasm` builds the engine and serves the page at `http://localhost:5173/` with the
movement scene. Then:

```sh
node tooling/camera-parity/bevy/run-suite.mjs --suite look --out <run> --levels first,third,drone --fps 60 --engine-sha <commit>
node tooling/camera-parity/bevy/run-suite.mjs --suite fov --out <run> --levels first,third,drone --fps 60 --engine-sha <commit>
```

Or record a built web app without a dev server: the `bevy-explorer-web-<sha>` artifact of a CI
run of this branch (`gh run download <run id> -R decentraland/dcl-one -n bevy-explorer-web-<sha> -D <dir>`),
or `make web`'s `dist/web`. `--web-app <dir>` serves the folder on loopback with the end-to-end
suite's server (`apps/bevy-explorer/e2e/driver/serve.ts`, the dev server's headers; the movement
scene is bundled) and opens it; the folder's `build-info.json` gives `--engine-sha` unless one is
passed:

```sh
node tooling/camera-parity/bevy/run-suite.mjs --suite look --out <run> --web-app <dir> --fps 30,60
```

The driver opens a headed Chrome as a guest on the track (`--url` changes the page), checks that
the player is on the track with the keyboard free (it releases the chat field the HUD focuses on
arrival), that the movement scene runs, that the recorder and the camera answer and that the
engine is the given commit (`--preflight-only` stops there), then records every scenario at every
level, frame rate and repeat. Keep the window in front: a covered window renders slower. The
browser holds the display's refresh rate, so a frame rate it does not divide (144 on a 240 Hz
display) needs `--no-vsync`. `--headless` is for checking the setup only: a headless Chrome
renders without the GPU.

`bevy/session.mjs` keeps one client open with a loopback control port, for trying console
commands (`/camera_state`, `/camera_mode`, `/movement_trace status`) between runs; it takes `--url` or `--web-app` as the driver does.

## 3. Compare

Record the Unity side twice, into two run directories, before comparing: the second run gives
the noise.

```sh
uv run tooling/camera-parity/analyze/camera_parity.py --unity <run> --unity-noise <second unity run> \
  --bevy <run> --bars tooling/camera-parity/bars.json --out <run>/report.md
```

The report's header states each client's pointer sensitivity as its recorder writes it: one
number for the Bevy Explorer (the camera's sensitivity), and for unity-explorer the debug panel's
camera sensitivity slider, the settings' horizontal and vertical sliders and the max speed each
level's axes took from them, then each client's measured frame rate per target. Then it lists
every setup check that failed (missing camera keys, a trace of another level, input mismatches, a
frame rate under 75 % of its target, pointer motion the client did not take, pointer motion the
scenario did not feed), the bars the noise widened, and one row per level, scenario and metric:
the medians over repeats for each client, the difference Bevy - Unity, the Unity noise, the bar
and the verdict, at the frame rate whose difference is largest against its bar. Last comes the
braking into the ends of the pitch range, read on the axis, as a table per frame rate (below).
The metrics are described at the top of `camera_parity.py`.

`--exclude '<level>/<client>/<file glob>'` (repeatable) leaves a trace out, for one spoiled by a
hand on the mouse or a stalled frame rate; the report lists what it left out.

### Pointer sensitivity

Gains compare only at the same sensitivity setting: unity-explorer's horizontal and vertical
sliders at 1.0 (its default; a saved profile can hold another value) and the Bevy Explorer's
sensitivity at its default 5. The analyzer reads `cam_sensitivity` from every trace's header and
turns it into a factor per level and axis against the default: unity-explorer's max speed of
the axis over the level's default, the Bevy sensitivity over 5. When unity-explorer's sliders are
not 1.0, or the two clients' factors differ, the report opens with a warning (also printed on
stderr) and adds "Gains, raw and normalised": every gain, raw and divided by its trace's factor,
judged on the normalised values. The Metrics table keeps the raw values.

### End-of-range braking on the axis

An orbit's rendered pitch is its ring geometry's, not linear in its axis, so `brake_zone` and
`limit` on the rendered pitch mostly measure the rings. The `axis_up.*` and `axis_down.*` metrics
read the axis itself as a 0..1 position (unity-explorer's `extra.cam.axis.y.value`, the Bevy
Explorer's `extra.cam.aim.pitch`): the mean speed over the last tenth of the range as a share of
the steady speed mid-range (`brake_ratio`, 1 is no braking) and the seconds to cross it
(`brake_s`). The report tables them as `ratio / seconds` for every client and frame rate, with
the seconds an unbraked crossing takes; `not reached` is a run that stopped short of the end.
They carry no bar in `bars.json` and are reported, not judged.

## 4. Frame rates the Bevy Explorer was not recorded at

The web client reaches a frame rate only as far as the machine and the browser allow. For the
others, the analyzer runs a model of this engine's player camera: the look axes' easing and
end-of-range braking, the aim's integration and clamp, the orbit's rings and screen tilt
(including third person's run widening the view), and the run's field of view.

```sh
uv run tooling/camera-parity/analyze/camera_parity.py --unity <unity run> --bevy <bevy run> \
  --bars tooling/camera-parity/bars.json --extrapolate 30,144 --out <bevy run>/report.md
```

`--extrapolate 30,144` replaces Bevy at 30 and 144 fps with the model's traces at that fixed frame
time, one per Bevy trace at `--extrapolate-from` (60 by default): each takes that trace's
starting aim, and for the run scenarios its ground speed and the time its glider opens and
closes (movement, not camera); the pointer motion and keys are the scenario's. The report marks
those rows `(model)`; Bevy traces recorded at those rates stay in the braking table beside them.

Check the model against the Bevy traces before reading an extrapolation:

```sh
uv run tooling/camera-parity/analyze/camera_parity.py --check-model <bevy run> \
  --bars tooling/camera-parity/bars.json --strict
```

It checks two things:

- Replay: each trace's own pointer motion and frame times (and for the run scenarios its ground
  speed, run key and glider) through the model has to reproduce the recorded yaw, pitch and field
  of view within 0.01 degrees (`--strict` exits 1 otherwise). This tests the model against the
  build at whatever frame rates the run happened to have.
- Fixed frame time: the model at each trace's mean frame rate, from the trace's starting aim,
  against the trace's metrics and the bars. This tests what extrapolation adds: a steady frame
  time instead of the recorded one.

The model assumes a steady frame time and takes movement from its source trace; it does not
re-simulate movement. A change to this engine's camera code needs the same change in the model
(`CameraModel` with `PerSecondAxis`, `view_pitch` and `ORBIT`); `--check-model` on a new run
shows whether it was made.

## 5. Run 1

The first recorded comparison: one Windows machine on the Balanced power plan. unity-explorer's
measurement build at 30, 60 and 144 fps; the Bevy Explorer's CI web build of commit 65656dc1b0 at
60 fps, and a run asked for 144 fps that reached about 87 (73 to 93). Three levels, eight
scenarios, two repeats each. One Bevy trace has pointer motion the scenario did not feed (a hand
on the mouse) and is left out; one stalled at 26 fps and stays in only as a replay point.

```sh
uv run tooling/camera-parity/analyze/camera_parity.py --check-model <bevy run 1> \
  --bars tooling/camera-parity/bars.json --exclude 'drone/bevy/look-pitch-end__fps144__r2.jsonl' --strict
uv run tooling/camera-parity/analyze/camera_parity.py --unity <unity run 1> --bevy <bevy run 1> \
  --bars tooling/camera-parity/bars.json --exclude 'drone/bevy/look-pitch-end__fps144__r2.jsonl' \
  --extrapolate 30,144 --out <bevy run 1>/report.md
```

Validation: the replay reproduces every Bevy trace within 0.0003 degrees of yaw and pitch and
0.00002 degrees of field of view, at 60, about 87 and the stalled 26 fps. At a fixed frame time,
3 of 118 judged rows at 60 fps and 4 of 120 at about 87 are over their bar, all `pitch2` of
`look-pitch-step`: the return segment ends near the end of the range when the run started there,
and a small difference in where it ends moves it between the analyzer's free-turn and
end-of-range readings.

The report opens with the sensitivity warning: unity-explorer's horizontal slider was 0.898
(a saved profile), so its yaw gain reads 0.0898 degrees per unit against 0.0996 to 0.1000 here.
Normalised, it is 0.1000 and every yaw gain passes its 5 % bar at every level and frame rate.

The braking table it prints (ratio / seconds; 1.00 / 0.83 s is no braking on the orbit, 1.47 s in
first person, at 120 units/s):

| level, end | Unity 30 | Bevy 30 (model) | Unity 60 | Bevy 60 | Unity 144 | Bevy 144 (ran at ~87) | Bevy 144 (model) |
|---|---|---|---|---|---|---|---|
| first, top | 0.99 / 1.48 s | 0.99 / 1.49 s | - | 0.87 / 1.69 s | - | 0.64 / 2.30 s | 0.34 / 4.28 s |
| first, bottom | 0.98 / 1.50 s | 0.98 / 1.50 s | 0.86 / 1.70 s | 0.86 / 1.70 s | 0.35 / 4.25 s | 0.64 / 2.31 s | 0.34 / 4.28 s |
| third, top | 0.89 / 0.93 s | 0.89 / 0.92 s | 0.99 / 0.83 s | 0.68 / 1.21 s | 0.99 / 0.83 s | 0.56 / 1.48 s | 0.38 / 2.15 s |
| third, bottom | 0.90 / 0.92 s | 0.89 / 0.93 s | 0.99 / 0.83 s | 0.70 / 1.19 s | 1.01 / 0.81 s | 0.55 / 1.50 s | 0.38 / 2.15 s |
| drone, top | 0.74 / 1.12 s | 0.74 / 1.12 s | 0.98 / 0.84 s | 0.38 / 2.14 s | 0.99 / 0.83 s | 0.27 / 3.07 s | not reached |
| drone, bottom | 0.74 / 1.12 s | 0.74 / 1.12 s | 0.99 / 0.83 s | 0.39 / 2.11 s | 0.99 / 0.83 s | 0.23 / 3.66 s | 0.09 / 8.82 s |

First person brakes more as the frame rate rises in both clients, and they agree. On the orbit
(third person, drone) they agree at 30 fps; above it unity-explorer's braking fades (its per-frame
ease leaves a step under its 1e-4 epsilon whole, and the orbit's step is 1.3e-4 at 30 fps and
3.3e-5 at 60), while here the per-second speed is cut by (1 - e^(-4.6 dt / decel)) every frame in
the last tenth and more frames brake harder. Unity first person's `-` cells: the upward segment
starts at -89 degrees and does not reach the top in its 11.5 s.

### Next run

1. unity-explorer's sensitivity sliders at 1.0; check the report has no sensitivity warning.
2. Reset the pitch at the start of every scenario in both recorders: run 1 started scenarios at
   different pitches, which distorts the pitch rows.
3. First person `look-pitch-end`: an upward segment of at least 15 s, so it reaches the top from
   -89 degrees.
4. Read the braking on the axis table, not `brake_zone` on the rendered pitch.
5. Record a second unity-explorer pass for the noise (`--unity-noise`).
6. 144 fps in the web client needs the Best performance power plan.

### Bars and noise

`bars.json` holds the accepted starting bars: turn gain 5 %; turn ease in and out (time to 1 %
left) the larger of 17 ms (one frame at 60 fps) and 10 %; the pitch's braking into the end of its
range, and the pitch it stops at, 0.5 degrees; the widest field of view while running 0.5 degrees,
and its rate of widening and narrowing 10 %. A bar is the larger of its `abs` and `rel` x the
Unity value. A metric without one (`coast`, `brake_s`, `brake_ratio`, `fov_base`,
`fov_rise_start`) is reported and not judged. The table's values change only by the owner's
decision.

Noise rule: the bar a run is judged against is the larger of the table's and twice the Unity
noise (`noise_factor`). The noise of a metric is the spread, max - min, of its values over the
Unity traces of one level, scenario and frame rate: the repeats in `--unity` and those in
`--unity-noise`. A row without two Unity traces keeps the table's bar.

The braking zone can be read no finer than one frame of the pitch's motion, so `look-pitch-end`
moves the pointer slowly (120 units a second): a frame of first-person pitch at 30 fps stays under
the 0.5 degree bar.

A difference over its bar is a miss. To keep a known difference visible without failing every
run, list it: `--write-misses <file>` writes the misses of a run, and `--misses <file>` judges a
later run against that list. A run then fails on a new miss, on a listed miss that is met, and on
a listed miss that moved past its recorded difference either way, by more than the bars'
`miss_band` (15 %). The bar itself has no band: a value over it is a miss, at or under it passes. `--strict` makes a failing run exit
1, and `--json` prints the whole result.

`--metrics <trace>` prints one trace's metrics and setup checks.

## Checking the analyzer

```sh
uv run tooling/camera-parity/analyze/camera_parity.py --selftest
```

The selftest writes traces of the scenarios in this directory from two models of the camera and
checks that the analyzer reads back the numbers the models are built from (gains, ease times, pitch
limits, the run's field of view), that the bars follow the table and widen with the noise, that
the verdicts move as they should, and that the setup checks catch a trace without pointer motion,
of another level, with input mismatches or with pointer motion the scenario did not feed. One
model updates each axis per frame, as unity-explorer's camera does, the other per second, as this
engine's does; both render an orbit's pitch through the same rings. They agree on everything but
the pitch of the orbiting levels (third person and drone) above 30 fps, where the per-frame
model's braking into the end of the range fades; the selftest expects the braking on the axis to
show that, and the sensitivity guard to warn on a slider off 1.0 and on clients set apart. It also
replays the Bevy model's own traces, rejects traces of another camera, and checks that the model
extrapolated from 60 fps reads as traces written at 30 and 144.
