# Reproduce local movement regressions

Use the paired tests to answer **does this change fix the reported failure?** Use the Web comparison to see how the same keyboard sequence behaves in a running Explorer under scene load. The Web comparison cannot force a worker reply to arrive at a particular point in a frame.

## Start with one command

From the root of a full dcl-one checkout, use Git, uv with Python 3.11+, Node 24, pnpm 12.21.0, rustup with Rust 1.99.1 and the [Explorer native build prerequisites](https://github.com/decentraland/dcl-one/tree/main/rendering/bevy-explorer). Rust tests run engine systems in-process. No desktop Explorer or browser is started by this command.

```sh
uv run --no-project --python 3.11 rendering/bevy-explorer/source/local-harness/locomotion/run.py
```

For the standalone archive, extract it, open the folder containing `run.py` and point it to your checkout.

```sh
uv run --no-project --python 3.11 run.py --repo "/path/to/dcl-one"
```

Start with `--case jump` for the small SDK-only check. `--case keyboard` and `--case ready` compile Rust tests. The default runs all three sequentially. Use `--out <new-directory>` for a short path on a drive with room for six disposable checkouts and four independent native build directories. Otherwise the command prints a new temporary directory. Missing commit objects are fetched by immutable ID from the upstream repository. Dependency installation may need network access.

The runner uses committed objects, ignores the caller's working changes and creates no commits. Keep the original repository and the output's `objects` directory available while using its temporary clones. Delete the output directory when done. Only share the summary and relevant sanitized evidence, never the clones, caches or Chrome profiles.

## Read the result

`summary.json` contains source tree IDs, per-arm exit codes, observation rows and log names. Each case must show **base red → fixed green**. Exit 0 requires this for every selected case. Exit 1 means at least one pair was unproven. Check `*-prepare.log`, `*-install.log` and the per-arm test logs. A missing observation, unrelated failure or successful baseline is insufficient.

| Case | What the fixture controls | Expected base symptom | Expected fixed observation |
|---|---|---|---|
| [Keyboard](inputs/README.md#keyboard-order) | Bevy key batches through the actual scene sender, including releases, repeats, remapping and action order | Decoded root events differ from the input sequence | All six sequences match for W/A/S/D, rebound G and a cross-action sequence |
| [Jump](inputs/README.md#short-jump) | A grounded Jump press and release in one 120 ms SDK update | Both events arrive and the next step stays on the floor | Positive lift, short apex of 0.90–1.15 m, then grounded with Jump released |
| [Ready movement](ready/README.md) | A captured stop queued after regular receipt and before velocity selection | The previous 8 m/s request persists for one 18.86 ms step, about 151 mm | Stop selected on that step, horizontal drift at most 0.1 mm, still stopped on step two |

The keyboard test examines the scene's root events. The Jump test uses the real controller with a test floor. The stop replay uses the engine character controller and enables the Web receive gate only in its temporary native test world. It measures the consequence of a specific queue order. It cannot establish the incidence of that order in gameplay.

[Source pins](pins.json) freeze a common control and three independent deltas. Only one fix is included in each deterministic pair. The Web candidate combines all three, with no test probes. To investigate a moving branch, verify its source delta separately before attributing these results to it.

## Web comparison

Use the [Web build requirements](https://github.com/decentraland/dcl-one/tree/main/apps/bevy-explorer), Git LFS, Node 24, pnpm 12.21.0 and hardware-accelerated Chrome. The following PowerShell example runs from the repository root. Set `$runner` to the extracted `run.py` path for the archive. Choose a new output directory each time.

```powershell
$runner = "rendering/bevy-explorer/source/local-harness/locomotion/run.py"
$pair = Join-Path ([System.IO.Path]::GetTempPath()) "locomotion-sources"
uv run --no-project --python 3.11 $runner --prepare-web --out $pair
if ($LASTEXITCODE) { throw "Source preparation failed" }
foreach ($arm in "base", "fixed") {
    $root = Join-Path $pair $arm
    git -C $root lfs pull --include="rendering/bevy-explorer/**,apps/bevy-explorer/**,rendering/avatar-preview/**"
    if ($LASTEXITCODE) { throw "Asset fetch failed" }
    uv run --no-project --python 3.11 "$root/apps/bevy-explorer/build-web.py" --no-opt
    if ($LASTEXITCODE) { throw "Web build failed" }
}
uv run --no-project --python 3.11 $runner --web-sources $pair --fps 60 --layers 0
uv run --no-project --python 3.11 $runner --web-sources $pair --fps 60 --layers 512
```

`--web-sources` checks both pinned indexes, tracked files, artifact manifests and optimization mode. If you already have two trusted Web exports, substitute `--web-base <base-dist/web> --web-fixed <fixed-dist/web>`. These are labelled **caller-supplied**. Their content hashes are recorded, but the operator owns the association with each source revision. Identical engine and controller code is rejected.

Each invocation exports one SDK7 track and serves the same scene to both clients over loopback. It runs one Chrome instance at a time. Use `--headed` for a visible window, `--chrome <executable>` to specify Chrome. The realm uses offline comms. The client can still request external services and assets.

1. Establish quiet performance first. Repeat with the same cap and increasing `--layers` from 0 to 4096. Transparent planes add overdraw without changing the floor or controller. Inspect `before.png` for framing. A plane count alone does not establish stress.
2. Use 30 or 60 as requested session caps. Compare **observed** frame intervals in `summary.json`. The measured buffer precedes the input tape. If pressure does not change cadence, increase the layers or use a more demanding GPU workload. Do not equate an FPS cap with a loaded frame.
3. Review the [keyboard tape, thresholds and clock boundaries](web/browser.md). Compare both denominators and outcomes for short presses. Same published tick numbers do not prove one controller read. No physical key-to-photon timing is reported.
4. Check `web.comparison` and each arm's `report.json`. Exit 0 means the candidate passed with comparable, decisive checks. Exit 2 indicates a candidate failure, 3 insufficient or mismatched evidence, 1 a technical error. A passing baseline is possible. Only the deterministic tests require red before green.

### Does the avatar stop while the key is held?

`--tape held` answers one question about two extracted Web builds: a movement key is physically down, so does the avatar keep walking? Both builds get the same key timing.

```sh
uv run --no-project --python 3.11 python -I <harness>/run.py --repo <dcl-one checkout> --tape held --web-base <base-dir> --web-fixed <fixed-dir> --out <new-directory>
```

| Case | Input | Counted when |
|---|---|---|
| `notch` W, D, then Forward rebound to G | Release and press 0, ¼ or ½ of a nominal frame apart, at a different point of the frame each time | Both scene rows carry one tick, and the scene ticked once per engine frame during the hold |
| `focus` W | A HUD button takes the focus while the key repeats | The keyboard stays unclaimed and repeats arrive after the focus change |
| `ordinary` W, D | A plain hold and a plain release | The scene received exactly one press and one release |

An attempt is **stopped** when, at the end of the hold, the requested or the actual speed is under 0.5 m/s. **Dipped** means the requested speed fell below 85% but the avatar was moving at the end. Release-press and focus attempts count only if the avatar was walking before the change. Attempts that miss their condition are listed under `excluded`, never as passes. The runner reads speed, position and frame times once per engine frame through the console. It repeats the cases at caps of 60, 30 and 10 FPS (`--fps`) and prints the frame intervals it observed. `--attempts` sets the count per key and cap, and `--rounds 2` repeats both builds in reverse order. With `--web-base` alone it checks one build. Each build directory needs the `sites-play.json` that its build writes.

Exit 0 means the base build stopped for every key and cap in the release-press case, the fixed build never did, and ordinary holds and releases match. Exit 2 means the fixed build stopped. Exit 3 means missing or mismatched evidence: too few valid attempts (under 3 or under a third; for ordinary holds, any missing), a base build that never stopped for some key and cap, a fixed build that stopped in an excluded attempt, or an attempt that began before the avatar was at rest. Exit 1 is a technical error. With one build, exit 0 means it never stopped and exit 2 that it did. `summary.json` has every attempt, and each run's `input-evidence.json` has its keys, scene rows and frames.

### Is a short jump lost?

`--tape tap-jump` answers one question about two extracted Web builds: Space goes down and up between two reads of the movement controller, so does the avatar jump? Both builds get the same key timing.

```sh
uv run --no-project --python 3.11 python -I <harness>/run.py --repo <dcl-one checkout> --tape tap-jump --web-base <base-dir> --web-fixed <fixed-dir> --out <new-directory>
```

| Case | Input | Counted when | Jumps owed |
|---|---|---|---|
| `tap` | On the ground, press and release 0, ¼ or ½ of a nominal frame apart, at a different point of the frame each time | Both edges carry one scene tick | 1 |
| `air-tap` | A jump held for 380 ms, then the same short tap at 580 ms | The tap's edges carry one scene tick and the avatar is in the air | 2 |
| `short`, `hold` | A press of 2½ frames (at least 80 ms) and of 700 ms | Every edge has its own tick | 1 |
| `air-repress` | A jump held for 380 ms, then a 200 ms press at 580 ms | Every edge has its own tick and the avatar is in the air | 2 |
| `air-notch` | Released and pressed again 0, ¼ or ½ of a frame apart while a held jump is in the air | The two edges carry one scene tick | 2, reported only |
| `idle` | No key for 2.5 s after the other cases | Always | 0 |

A tick is one controller read as long as the scene ticks once per engine frame. The tape compares the scene's frame and tick numbers around the keys and excludes the attempt if they drift apart. A launch is a rise of the requested vertical speed by more than 1.5 m/s. An attempt is **lost** with fewer launches than owed and **extra** with more. The count runs until after the landing, so one press that jumps twice is extra. Attempts that miss their condition are listed under `excluded` with their outcome, never as passes. `edges-not-observed` mostly means that the two edges fell into different ticks and the later one replaced the earlier in the scene store.

In `air-notch` a renderer that sends a frame's presses before its releases shows the controller the wrong order. That is a separate defect from the lost press, so this case never changes the result.

`--fps`, `--attempts` (taps per cap, 26 by default, with a third as many air taps and a sixth of the others), `--rounds` and one build alone work as for the held tape. The two builds need different movement scenes. The engine may be the same.

Exit 0 means the base build lost presses in `tap` and `air-tap` at every cap, and the fixed build jumped exactly as often as owed in every valid attempt. Exit 2 means the fixed build lost a press or jumped too often. Exit 3 means missing or mismatched evidence: too few valid attempts (under 3 or under a third), a base build that lost nothing in `tap` or `air-tap`, a base build that failed a case that should work in both, a wrong count in an excluded attempt on the ground of the fixed build, or a normal jump whose height differs by over 15% between the builds. Exit 1 is a technical error. With one build, exit 0 means it lost nothing and exit 2 that it did.

[Future work](FUTURE_WORK.md) lists the separate investigations and the evidence each would need.
