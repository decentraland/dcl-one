# Locomotion input regressions

Run the same behavioral assertion on each arm. The common base is commit
`8a27d338e72be93c7ac129ca98d8def52a4b75ec` docs(adr): Pulse is the online authority (#4282).
A fixed arm keeps that HEAD and applies the isolated source diff for its case. Provide a pristine fixed
checkout for each case as the fixture source. It can also be the fixed arm's target checkout.

From the package root, choose `keyboard` or `jump` for `$case`. `$base`, `$fixed`, and `$fixedSource`
are absolute paths to disposable checkouts. `prepare.py` checks the pinned behavior and fixture blobs
and installs the test scaffolding. It emits `LOCOMOTION_PREPARED` followed by one JSON object.

```sh
uv run --no-project --python 3.11 inputs/prepare.py --checkout "$base" --case "$case" --arm base --fixed-source "$fixedSource"
uv run --no-project --python 3.11 inputs/prepare.py --checkout "$fixed" --case "$case" --arm fixed --fixed-source "$fixedSource"
```

If the preparation files are installed in the Explorer local harness, use
`rendering/bevy-explorer/source/local-harness/locomotion/inputs/prepare.py` as the script path.

## Keyboard order

In each checkout's `rendering/bevy-explorer/source`, use the pinned native CI toolchain and native build dependencies.

```sh
cargo +1.99.1 test --locked --profile ci-test -p scene_runner --lib locomotion_keyboard_repro -- --nocapture --test-threads=1
```

The test inserts keyboard events into a minimal Bevy world, runs keyboard state and the actual scene
pointer sender, then decodes root `PointerEventsResult` payloads. The tapes cover W/A/S/D, Forward
rebound to G, retained releases, re-presses, repeats, and cross-action ordering. CRDT timestamps are
monotonic ordinals in this test.

Each `LOCOMOTION_RESULT` JSON object reports `case: "keyboard"`, `scenario`, `observed`, `expected`,
and `ok`. On base, expect an `ok: false` row with different decoded sequences and a nonzero test
exit. On fixed, expect exit zero and six `ok: true` rows for `KeyW`, `KeyA`, `KeyS`, `KeyD`, `KeyG`,
and `cross-action`.

## Short Jump

From each checkout root, use Node 24 and pnpm 12.21.0 with the Movement Scene lockfile.

```sh
pnpm --dir rendering/bevy-explorer/source/movement-scene install --frozen-lockfile
pnpm --dir rendering/bevy-explorer/source/movement-scene test
```

The standard scene test runner executes the real Movement Scene and SDK. The fixture sends one
root Jump Down and Up in the same 120 ms update, then reads the controller's vertical request
and follows it to landing in the test's flat-floor model. One explicit `engine.update` defines the
fixture's input batch. CRDT ordinals and the public tick number supply ordering metadata.

The `LOCOMOTION_RESULT` JSON object reports `case: "jump"` and `scenario: "closed-root-tap"`.
On base, expect both SDK edges, `held: false`, `firstLiftM: 0`, `ok: false`, and an assertion
failure for the missed launch. On fixed, expect `ok: true`, positive `firstLiftM`, `apexM` from 0.9
to 1.15, `landingY` below 0.001, and exit zero. The displacement here comes from the test-floor model.

Read the JSON after `LOCOMOTION_RESULT ` anywhere on a runner output line. Only a behavioral result
row can qualify an arm. Treat a missing marker, a compile error, and any unrelated failing test as a
harness failure. Preserve raw runner output with each result.
