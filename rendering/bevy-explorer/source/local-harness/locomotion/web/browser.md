# Web locomotion smoke

Use Node.js 24 and a hardware-accelerated Google Chrome or Chromium. The [paired runner](../README.md#web-comparison) starts the loopback realm and both browser sessions. Extract each Web artifact so its `index.html`, `app.html`, `engine/`, `bridge-scene/` and `movement-scene/` sit directly in the supplied directory. From the extracted harness directory:

```sh
uv run --no-project --python 3.11 run.py --repo "/path/to/dcl-one" --web-base "/path/to/base/dist/web" --web-fixed "/path/to/fixed/dist/web" --fps 30 --layers 0 --headed
```

Repeat with `--layers 512` and inspect the resulting frame intervals. Both arms use the same tape and acceptance gates. The `arm` field labels the artifact supplied by the operator. It does not configure a gameplay switch. `--fps` accepts 30 or 60. Omit `--headed` for current Chrome headless mode. If headless cannot expose a hardware render device, repeat both arms headed. `--chrome` or `CHROME_PATH` may point to an absolute executable.

The driver binds the app and Chrome DevTools to loopback. It serves the ordinary HUD shell and isolated app document with the Explorer's per-path headers. It directs the two bundled scene descriptors' content URLs to their local artifact paths while preserving the entity CIDs, code and content bytes. The browser uses its own profile in the output directory and requests the local guest entry. Entering the track must produce a signed-in in-world state with no keyboard claim. The engine's `guest` flag is retained as evidence and can be false in an otherwise valid local session. No account keys are required or recorded by the driver.

The driver checks the live track CID given by the realm's `/about` and the live Movement Controller CID in the bundle. Each trial starts grounded and stationary at the named `track-centre` spawn on parcel `24,44`. Chrome uses a 1600 × 900 viewport at DPR 1 and requests the high-performance GPU. The configured WebGPU device is inspected on the engine render worker. Software fallback, unknown device identity, or an unfocused or non-isolated canvas invalidates the run. Keep other high-load software closed and avoid touching the window during either arm.

## What the tape measures

| Check | Evidence |
|---|---|
| Held W, A, S, D | Trusted edges, retained SDK ordinals, observed displacement and horizontal velocity, opposite and perpendicular directions |
| W+D → W → idle | Diagonal velocity, continued forward velocity after releasing D, SDK order and final rest |
| Short Space, six attempts | Measured DOM hold, retained Jump ordinal pair and tick number, polled vertical pose from the grounded start |
| Held Space | Ordered press and release with a physical rise above the start |
| W tap, three attempts | Descriptive displacement and retained order |
| W release–repress, four attempts | Near-closed Up/Down in ordinary forward travel, SDK order and sampled retained velocity |
| Remap W → G | HUD readback, inactive W, moving G and three G release–repress attempts. Remap also leaves a separate readback result |
| Stop | Two grounded stationary readings separated in time, with under 0.02 m observed drift |

CDP produces trusted DOM events targeted to the owned canvas. These events do not include keyboard hardware or OS dispatch. The report stores Node monotonic send/ack times and separate page monotonic DOM and console query times. Do not subtract the two clocks. Poses and movement state are observations through asynchronous console queries. Each read has a start and end bracket. The reported short-jump peak is a sampled lower bound on apex height.

A retained `PointerEventsResult.tickNumber` is the published SDK input-event tick. A shared tick and increasing ordinals establish a same-tick ordered pair in the scene store. They do not identify the controller read, the exact physics frame that selected its reply, or a scheduler fast-path hit. Repeated reads of the retained store can miss an edge. A missing row is inconclusive, while a fully observed reversal is a failure. A short same-tick jump needs a measured rise above 0.20 m. A zero-rise observation without sufficient pose coverage remains inconclusive. The short-pulse limit is the smaller of 30 ms and the nominal frame interval. A notch pass requires a qualified same-tick pair, two or more post-pair speed samples and at least 85% of the pre-notch speed across those samples.

The frame sample is a complete engine `/performance_state` buffer before the tape, while centred in the selected realm. The first new buffer is discarded to exclude boot and cap transitions. Reported p50, p95 and max use the engine's wall-frame deltas in milliseconds. They describe engine update cadence, not CPU work time, display present time or input-to-photon latency. A pressure profile name does not certify heavy load. Compare the measured frame times and the centred screenshot.

## Reports and paired comparison

- `report.json` contains `schemaVersion`, `platform`, `arm`, `status`, `transport`, `checks`, `metrics`, `environment`, `errors` and `evidence`. Frame summaries are at `metrics.frameTimeMs` with `n`, `p50`, `p95` and `max`. The two short-path totals are `metrics.shortJump` and `metrics.releaseRepress`.
- `input-evidence.json` has the CDP sends, DOM events, focus changes, timed physical readings and original SDK pointer snapshot values with their decoded rows. Use `trustedTape` and the final run status before attributing a behavior result.
- `environment-evidence.json` has bundle hashes, the live scenes and spawn, configured device inspection and original engine performance snapshots. `before.png` is the centred track before the measurement, and `after.png` shows the final state if screenshots were available. Chrome's output and isolated profile remain beside the files. Review browser logs and screenshots before sharing them outside the test team.
- Exit 0 means pass. Exit 2 means a valid run with an observed behavior failure. Exit 3 means the available evidence was inconclusive. Exit 1 means a technical or verification error and forbids using the run as behavioral evidence. A valid failure stays visible even if another check was inconclusive.

For matched arms, compare the track CID, target FPS, headed mode, Chrome version, effective viewport including canvas backing size, and `environment.adapter` including vendor, architecture and exposed device/backend fields. Browser redaction can leave the device model or backend blank. Use the same machine and GPU selection for both arms. Record both engine and controller identities to pin the two inputs being compared. Compare the checks and pulse denominators separately from frame cadence. The pressure row uses the same fixed device and viewport as quiet.
