# Reproducing the live Pulse replication benchmark

These three `explorer-replication-*` scenarios and the `replication_stack` fixture stay until
[`comms-e2e replication`](REPLICATION_BENCHMARK.md) can run from `main`: it needs the explorer's
`/live_record` and the shared case file with `after_hold_ms` and `tap_ms`. Then they go, and this
runbook with them.

This benchmark compares the movement a real native Bevy Explorer receives and plays with the
movement its peer sends. It also measures the Pulse traffic at both clients' UDP sockets.
Use it for networking PRs that change state timestamps, pacing, buffering, interpolation or
transport framing.

## 1. Prepare builds

Use a current checkout containing the benchmark harness. Build the runner and the optional local
stack fixture from `services/catalyst` using the repository's pinned Rust toolchain.

```sh
export DCL_ONE_ROOT="$(git rev-parse --show-toplevel)"
cd "$DCL_ONE_ROOT/services/catalyst"
cargo build --locked -p catalyst-comms-e2e --bin comms-e2e --bin replication_stack
```

The examples below use `comms-e2e` and `replication_stack` as commands. Use the absolute paths
to the built executables under your Cargo target directory (usually `target/debug`), or put that
directory on `PATH`. On Windows the executables have an `.exe` suffix. Keep build and report files
in your designated local task directories.

Get a headless Explorer build for each revision being compared. Prefer the matching headless CI
engine artifact; extract the engine and `dcl_deno_ipc` sidecar together. To build locally, follow
[the headless build instructions](../../../rendering/bevy-explorer/source/docs/headless-sdk-preview.md#testing-it-locally).
Use the same operating system and build profile for both revisions. The engine must expose
`/world_state`, `/pulse_state`, `/move_player_to`, `/player_position`, `/movement_profile` and
`/foreign_movement` with `timeline.lead_ms` and `timeline.drawn_secs`. Against a build that does not
report `timeline.drawn_secs` the scenarios stop before sampling and say so; to measure such a
revision, add the field to its `movement_report`.

## 2. Start a private Pulse stack

Use a private, otherwise idle test realm. For a minimal reproduction, the fixture starts the actual
Pulse ENet server from the checkout and a blank offline realm so no scene loading or shared public
traffic affects the run. Leave it running in another terminal.

```sh
replication_stack --api 127.0.0.1:5210 --pulse 127.0.0.1:5217 --api-front 127.0.0.1:6210
```

Create a baseline stack file, replacing the Explorer path with the matching binary. Use absolute
paths so the actor can isolate its working directory for each client.

```toml
api = "http://127.0.0.1:5210"
pulse_enet = "127.0.0.1:5217"

[explorer]
binary = "/absolute/path/to/main/headless"
api_front = "127.0.0.1:6210"
pulse_front = "127.0.0.1:6217"
arguments = [
  "--base-domain", "example.invalid",
  "--gateway", "http://127.0.0.1:6210",
  "--portables="
]
```

Save it as `main-stack.toml`. Copy it to `pr-stack.toml` and change `binary` to the candidate
headless build. The fixture implements a blank content realm and Pulse. The full-stack
`comms-e2e doctor` also checks unrelated API and gatekeeper endpoints that this fixture omits.
With a full local stack, use its usual stack configuration and doctor command instead.

For a server-side change, run the stack fixture/server built from the baseline revision for the
baseline arm, then restart with the candidate server for the candidate arm. For client-only changes,
keep the server fixed. For changes spanning both, use the matching server/client pair in each arm.
Record the server and client commit IDs with the reports. Make sure the realm remains private and
empty, the stack's advertised addresses match the configured fronts, and the front ports are free.
The benchmark allocates a second UDP front on the same interface for the observer.

## 3. Run matched A/B measurements

Use the same harness binary, stack settings (except the revision under test), seed, machine and
repeat count. The three named probes are opt-in. The following POSIX shell example takes three fresh
boots per revision and network. Run them sequentially since the API and sender fronts use fixed ports.

```sh
set -e
mkdir -p results
for scenario in explorer-replication-clean \
                explorer-replication-100ms-jitter \
                explorer-replication-150ms-jitter; do
  comms-e2e run "$scenario" --stack-file main-stack.toml \
    --transport enet --seed 5117 --repeat 3 --strict --deadline 300 \
    --work-dir results/main --report "results/main-$scenario.json"
done
# Restart the private fixture with the candidate server here for server changes.
for scenario in explorer-replication-clean \
                explorer-replication-100ms-jitter \
                explorer-replication-150ms-jitter; do
  comms-e2e run "$scenario" --stack-file pr-stack.toml \
    --transport enet --seed 5117 --repeat 3 --strict --deadline 300 \
    --work-dir results/pr --report "results/pr-$scenario.json"
done
```

The runner starts two real headless Explorer clients at 60 Hz with independent wallets and profiles.
Both share the API front, while their Pulse sockets have separate fault links. The observer stays
near the middle of a 24 m shuttle path. The sender moves eight four-second legs at 6 m/s. The whole
path must lie within 30 m of the observer, Pulse's default nearest tier, by the positions each
client reports for itself; keep `PULSE_AOI_TIER0_RADIUS` at its default. The
clean profile adds no delay; the jitter profiles draw uniform sender uplink delays of 80–120 or
120–180 ms without reordering. All profiles use a clean downlink and zero configured loss.

## 4. Read and compare reports

Each repeat provides a `replication` note in `results[].notes[]`. Within the note's `value`:

- `movement.velocity_change_m_s`: P50, P95 and P99 of the horizontal velocity-change residual.
  A 0.1-second change uses two 0.05-second velocity spans; the sender's own change is subtracted
  from the observer's change after fitting one constant path lag.
- `movement.position_error_cm`, `movement.lag_ms`, sender speed, sample counts and actual sample
  frequencies: context for the jitter results. A low velocity change counts only with a low
  position error: an avatar that lags unevenly can still move smoothly. The measurement excludes
  direction-change intervals and frame gaps above 25 ms. Each sampled stream must reach 50 Hz and
  at least half the expected steady frames must be usable; the median measured sender speed must be
  within 10% of 6 m/s. On every leg the observer's avatar must cover the sender's displacement, and
  the newest state's server time must advance with the run, both to within 25%: a frozen avatar has
  no velocity change and would otherwise score as smooth.
- `wire.moving.sender.uplink.kbit_s`: moving sender's measured IP-layer upload.
  `wire.moving.observer.downlink.kbit_s` is the observing client's download.
  `wire.moving.total_kbit_s` sums both directions for both clients.
  `wire.idle` gives the corresponding five-second idle measurement. `pulse_fronts` names both relay addresses, and `pulse_flows` confirms each link handled exactly one client flow.
- `trace` names the saved `replication-trace.json` containing both sampled paths, timing and leg
  boundaries. The observer's samples carry the time of the frame that drew them
  (`timeline.drawn_secs`), moved onto the run's clock by one constant, so neither when a command
  reached the engine nor the order the engine answered in adds jitter to them. The sender's
  samples use console acceptance time, which can be a frame off. That noise shows in
  `sender_velocity_change_m_s` and is part of the residual: compare it across runs, and repeat runs
  with unusually high sender jitter before attributing the residual to the network. The
  `console_trace` file contains redacted raw timed console responses and is retained before metric
  validation.

Compare these percentiles only across runs of this runner. Explorer's replication tools use
the observer's playback time for each frame. This runner fits one lag to the whole trace, so
the same recording can produce different velocity-change percentiles. If either client opens
a second UDP flow during startup or measurement, repeat the run with fresh clients.

The link counts actual UDP datagrams received from the client before an uplink fault and
successfully sent to the client after a downlink fault. Every datagram contributes its actual UDP
payload length, including ENet control and framing bytes. The IP byte count adds the UDP and base
IPv4/IPv6 header lengths (28/48 bytes), assuming no IP fragmentation or extension headers. Rates use
decimal kilobits per second and include all Pulse traffic in the phase. Ethernet framing, ICMP and
the relay's separate backend hop are outside the client-facing counter. A closed socket cannot
measure traffic that never reaches it. This does not need an elevated packet capture.

For a simple comparison, take the median of each per-repeat metric with the standard Python library:

```sh
python3 - <<'PY'
from pathlib import Path
from statistics import median
import json

for profile in ("clean", "100ms-jitter", "150ms-jitter"):
    print(profile)
    for arm in ("main", "pr"):
        path = Path("results") / f"{arm}-explorer-replication-{profile}.json"
        report = json.loads(path.read_text())
        result, = report["results"]
        assert result["outcome"] == "passed", f"{path}: {result['outcome']}"
        rows = [note["value"] for note in result["notes"] if note["key"] == "replication"]
        assert rows, f"{path}: no measurements"
        def metric(*keys):
            values = []
            for row in rows:
                for key in keys:
                    row = row[key]
                values.append(row)
            return median(values)
        print(arm,
              "n=", len(rows),
              "P50/P95/P99 m/s=", *(round(metric("movement", "velocity_change_m_s", p), 3)
                                   for p in ("p50", "p95", "p99")),
              "position error P50/P95/P99 cm=", *(round(metric("movement", "position_error_cm", p), 1)
                                                  for p in ("p50", "p95", "p99")),
              "lag ms=", metric("movement", "lag_ms"),
              "sender up kbit/s=", round(metric("wire", "moving", "sender", "uplink", "kbit_s"), 3),
              "observer down kbit/s=", round(metric("wire", "moving", "observer", "downlink", "kbit_s"), 3),
              "total kbit/s=", round(metric("wire", "moving", "total_kbit_s"), 3))
PY
```

Compare repeated boots, sample quality and the clean-link control before attributing a difference
to the PR. A pass means the live benchmark completed with valid measurements and connections;
performance deltas are evaluated against the corresponding main reports. The benchmark exercises
native ENet and the remote avatar transform pipeline in render-free clients on a controlled
network. To assess browser rendering, WebTransport or physical network behavior, use a separate
measurement on that transport and platform.
