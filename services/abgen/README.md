# ABGen

ABGen converts a published entity into asset bundles for Explorer. The Rust workspace
is pinned to [ABGen 0.29.1 and its component licenses](PROVENANCE.md). It builds
independently of Catalyst. See the [service decision](../../docs/adr/2026-12-29-abgen-lambda.md)
and [direct invocation contract](../../docs/adr/2026-12-01-abgen-conversion-by-direct-invocation.md).

## Hosting options

The `abgen` binary serves HTTP requests and generates bundles on demand. From
this directory, run `nix develop`, then `cargo build --locked -j 2 -p abgen --bin abgen`
and `target/debug/abgen --help` to inspect the server settings. This mode can
run independently of Lambda.

Automatic conversion runs after a local publication. Choose one backend on
every Catalyst replica. Leaving both unset disables submission.

| Catalyst setting | Execution | Idle cost |
| --- | --- | --- |
| `ABGEN_LAMBDA_FUNCTION` | Managed asynchronous Lambda invocation | No provisioned workers. Storage and logs still cost money. |
| `ABGEN_WORKER_URL` | Operator runs `abgen-lambda --worker` on a host or in a container | The process stays up. The operator pays for compute and storage. |

DEV uses Lambda for intermittent demand. Both modes keep the same Catalyst queue,
retry budget and verification. There is no automatic failover.

## Self-hosted worker

Use one private, persistent directory per worker and one worker per node origin.
The following examples run from `services/abgen` as a non-root user. Generate
the token once, keep it outside the checkout and provide it to Catalyst through
a protected file. Use a fresh shell without AWS, S3, Redis or SNS settings.

```sh
umask 077
export ABGEN_WORKER_DIR="$HOME/.local/share/abgen"
export ABGEN_WORKER_TOKEN_FILE="$HOME/.config/abgen/worker-token"
mkdir -p "$ABGEN_WORKER_DIR" "$(dirname "$ABGEN_WORKER_TOKEN_FILE")"
test -s "$ABGEN_WORKER_TOKEN_FILE" || openssl rand -hex 32 > "$ABGEN_WORKER_TOKEN_FILE"
export ABGEN_WORKER_ORIGIN=https://node.example.org
```

Set the origin to the exact `PUBLIC_URL` of this node. Use HTTPS or literal
loopback HTTP. The worker accepts only that origin's `/content` and
`/worlds-content-server` bases. Keep the default `PLATFORMS=windows,mac`.
The shared token must be 32–256 visible ASCII bytes. Both processes also
support `ABGEN_WORKER_TOKEN` in place of the file.

### Native process

Enter `nix develop` in this directory and run

```sh
export ABGEN_ROOT="$PWD"
cargo build --locked -j 2 --release -p abgen-lambda
target/release/abgen-lambda --worker
```

The default listener is `127.0.0.1:5148`. Set `ABGEN_WORKER_BIND` to change
it. Keep the runtime data and libraries from the build environment available.

### Linux container

Use the same image as Lambda with the worker argument. The bind mounts keep
the token read-only and preserve the queue and results across restarts.

```sh
nix build .#lambdaImage -L
docker load -i result
docker run --rm --read-only --cap-drop ALL --tmpfs /tmp:rw,mode=1777 \
  --user "$(id -u):$(id -g)" -p 127.0.0.1:5148:5148 \
  --mount "type=bind,src=$ABGEN_WORKER_DIR,dst=/data" \
  --mount "type=bind,src=$ABGEN_WORKER_TOKEN_FILE,dst=/worker-token,readonly" \
  -e ABGEN_WORKER_DIR=/data -e ABGEN_WORKER_TOKEN_FILE=/worker-token \
  -e ABGEN_WORKER_ORIGIN -e ABGEN_WORKER_BIND=0.0.0.0:5148 \
  abgen-lambda:0.29.1 --worker
```

### Connect Catalyst

Keep `POST /jobs` private and use HTTPS between hosts. Only literal loopback
can use HTTP. Check liveness with `GET /ping`. Proxy only `GET` and `HEAD`
under `/results/` to a public HTTPS origin. Preserve object paths, bytes and
headers. Avoid caching missing keys. Never expose the volume root. The public
result base must pass Catalyst's outbound checks, which exclude private
addresses, embedded credentials, redirects, queries and fragments.

The example uses a separate public results host. With `NODE_POSTURE=island`
or `journey`, use the node's own public host for the results path and keep
the job endpoint on loopback or that host. Route `/results/` directly to
the worker at the proxy.

For a worker on the Catalyst host, set these variables on Catalyst. Supply the
path to its own copy of the token and leave `ABGEN_LAMBDA_FUNCTION` unset.

```sh
export PUBLIC_URL=https://node.example.org
export ABGEN_WORKER_URL=http://127.0.0.1:5148/jobs
export ABGEN_WORKER_TOKEN_FILE="$HOME/.config/abgen/worker-token"
export ABGEN_RESULT_CDN=https://bundles.example.org/results
```

Catalyst verifies both platform manifests here. The node's `/ab-cdn` route
tries `ABGEN_UPSTREAM_AB_CDN` first when configured. Clear that setting to
serve from local publications and the worker alone. Result reads are passive.

### Operation and recovery

Run under a supervisor that restarts on failure. The worker persists a job
before HTTP 202, converts one at a time and holds one waiting job. Reposting
a pending job returns 202. HTTP 429 or 503 pauses Catalyst sends. A conversion
exceeding 900 seconds stops the process. After three interrupted starts the
worker drops that local entry. For errors or missing results, Catalyst checks
the CDN and retries under its [existing policy](../catalyst/docs/metrics/abgen.md).
Inspect `/abgen-conversion/status`, worker logs and free space. Allow room for
scratch files and retained objects. The worker does no automatic pruning.

Bevy variants are enabled by default. Scene LODs are optional. Enable them
only on Linux with `ENABLE_LODS=1` and `ABGEN_SANDBOX_SECCOMP=required`
in the worker environment. Startup requires the local scene sandbox check
to pass. Keep the default isolation of the parent process.

Before changing backends, pause local publishing, drain the worker and check
for open and awaiting rows. Preserve results already served. Change the
destination, credentials and result base together across replicas. To disable
submission, clear both destinations and the worker token including its file
setting. Keep the result base available for reads.

## Local checks

From this directory, enter `nix develop` and run

```sh
export ABGEN_ROOT="$PWD" CARGO_BUILD_JOBS=2
cargo test --locked -p abgen-lambda -p abgen-native -- --test-threads=1
cargo build --locked -p abgen-lambda
python3 smoke.py --binary target/debug/abgen-lambda
python3 worker_smoke.py --binary target/debug/abgen-lambda
```

The conversion test processes a local GLB and checks the order of bundle and manifest
writes. The smoke test uses a loopback object store, rejects an unlisted host and
repeats direct events for both content paths. The worker test interrupts
a conversion and checks restart, overload, duplicate submission, a failed
write and the published bundles and Bevy variants without AWS credentials.

To include Catalyst, set `CATALYST_TEST_DATABASE_URL` for a disposable
PostgreSQL cluster. From the repository root, run `cargo test --locked
--manifest-path services/catalyst/Cargo.toml -p catalyst --lib abgen:: --no-run`.
Pass the absolute path to the printed test executable as `--catalyst-test`
on the worker smoke command above. The fixture creates local deployment
rows for a scene, hosted World, wearable and emote, then exercises dispatch
and verification through loopback test endpoints.

On a Linux ARM64 builder with Docker, run

```sh
nix build .#checks.aarch64-linux.lambda-tests --no-link -L
nix build .#lambdaImage -L
docker load -i result
python3 smoke.py --image abgen-lambda:0.29.1
python3 worker_smoke.py --image abgen-lambda:0.29.1
```

The [workflow](../../.github/workflows/abgen.yml) checks the image on pull requests.
Main builds retain `image.tar.gz` and `SHA256SUMS` as `abgen-lambda-<commit>` for 30 days.
The infrastructure deployment command verifies the build and archive before publishing to a registry.

## Lambda invocation

Catalyst sends a direct event with `entityId` and `contentServerUrl`. Use an HTTPS
content base ending in `/content` or `/worlds-content-server`. Set
`ALLOWED_CONTENT_SERVER_HOSTS` to the exact host names, comma-separated, for both modes.
Set `CONTENT_SERVER_URL` for jobs without an explicit URL. The converter checks existing
manifests before rebuilding. Acceptance by Lambda alone says nothing about publication.

The deployment supplies `AB_VERSION`, `WEARABLE_AB_VERSION`, `PLATFORMS`,
`ABGEN_S3_ENDPOINT`, `ABGEN_S3_REGION`, `ABGEN_S3_BUCKET` and the execution role.
With `ABGEN_S3_PATH_STYLE=1`, the bucket setting may include a path prefix.
Use a separate output location for candidate checks.

For LODs set `ENABLE_LODS=1` and point `ABGEN_SCENERUN_FUNCTION` at the matching
tenant-isolated function by name. That function runs with `ABGEN_LAMBDA_MODE=scenerun`
and only needs permission to write logs. Only enable `ABGEN_SANDBOX_PARENT_MEMORY=accept`
on that isolated runner. Keep LODs off when no isolated runner is available.
