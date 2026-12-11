# Camera parity

Records the player camera in the Bevy Explorer and in unity-explorer under the same scripted
pointer motion and running, and compares the two: how fast each level turns per unit of pointer
motion, how the turn eases in and out, how the pitch slows into the end of its range, and how the
field of view widens while running.

Both clients record with their movement trace recorders, which exist only in measurement builds:
`/movement_trace` in the Bevy measurement build of this branch, and the locomotion recorder of
unity-explorer's measurement draft (based on decentraland/unity-explorer#10652). The format both
write is [trace-format.md](trace-format.md).

| Path | What it is |
|---|---|
| `trace-format.md` | Scenario and trace format, camera keys included |
| `scenarios/look/` | Pointer motion at rest: steps of constant motion across and up and down, and the pitch driven slowly into both ends of its range |
| `scenarios/fov/` | Running held and released, run to jog, and a glide while running |
| `unity/run-suite.mjs`, `unity/mcp.sh` | Records a suite on a running unity-explorer through its MCP server |
| `bevy/run-suite.mjs`, `bevy/session.mjs` | Records a suite on the web client through the repository's web driver; a long-lived session for probing |
| `analyze/camera_parity.py` | Measures each trace, pairs the clients and judges the differences |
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

Get the Windows build of the measurement draft: its pull request builds on GitHub Actions with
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
level's axes took from them. Then it lists every setup check that failed (missing camera keys, a
trace of another level, input mismatches, a frame rate under 75 % of its target, pointer motion
the client did not take), the bars the noise widened, and one row per level, scenario and metric:
the medians over repeats for each client, the difference Bevy - Unity, the Unity noise, the bar
and the verdict, at the frame rate whose difference is largest against its bar. The metrics are
described at the top of `camera_parity.py`.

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
of another level or with input mismatches. One model updates each axis per frame, as
unity-explorer's camera does, the other per second, as this engine's does. They agree on
everything but the pitch of the orbiting levels (third person and drone) at high frame rates or a
slow motion, where the per-frame model's easing stops short; the selftest expects the analyzer to
report that difference. Recorded runs decide whether the clients show it.
