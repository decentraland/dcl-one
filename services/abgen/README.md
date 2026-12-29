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

For automatic conversions after publication, Catalyst currently sends jobs
to `ABGEN_LAMBDA_FUNCTION`. Leaving that setting empty disables dispatch.
`ABGEN_RESULT_CDN` is a read endpoint and cannot submit jobs. The standalone
server does not yet accept those asynchronous jobs. A self-hosted backend
will need an authenticated submission endpoint and the same result checks.

DEV uses the Lambda image to handle bursts without keeping a worker running.
The checks below cover that deployment.

## Local checks

From this directory, enter `nix develop` and run

```sh
export ABGEN_ROOT="$PWD" CARGO_BUILD_JOBS=2
cargo test --locked -p abgen-lambda -p abgen-native -- --test-threads=1
cargo build --locked -p abgen-lambda
python3 smoke.py --binary target/debug/abgen-lambda
```

The conversion test processes a local GLB and checks the order of bundle and manifest
writes. The smoke test uses a loopback object store, rejects an unlisted host and
repeats direct events for both content paths. It requires no AWS credentials.

On a Linux ARM64 builder with Docker, run

```sh
nix build .#checks.aarch64-linux.lambda-tests --no-link -L
nix build .#lambdaImage -L
docker load -i result
python3 smoke.py --image abgen-lambda:0.29.1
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
