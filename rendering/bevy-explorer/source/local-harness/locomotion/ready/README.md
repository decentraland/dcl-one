# Ready movement replay

The same captured stop arrives immediately after the final ordinary receive pass in each arm. The engine's actual receive, scene lifecycle, CRDT application, movement picker and character controller process it. The fixture fixes the publication order so it does not depend on the scene worker's timing.

Use one clean, disposable checkout per arm.

| Arm | Exact revision |
|---|---|
| Base | `8a27d338e72be93c7ac129ca98d8def52a4b75ec` docs(adr): Pulse is the online authority (#4282) |
| Fixed | `2e03fe7a3bb544516f035ff253d3d03084059aed` merge: isolate the extra movement pass from scene message delivery |

Prepare each arm once using the repository's pinned toolchain.

```sh
uv run --no-project python /absolute/harness/ready/prepare.py --checkout /absolute/base-checkout --arm base
uv run --no-project python /absolute/harness/ready/prepare.py --checkout /absolute/fixed-checkout --arm fixed
```

Run the test from `rendering/bevy-explorer/source` in each prepared checkout.

```sh
cargo test --locked --profile ci-test -p user_input avatar_movement::ready_replay_test::captured_stop_is_selected_before_the_first_kcc_step -- --exact --nocapture
```

The test prints one line starting with `READY_MOVEMENT_JSON ` after verifying the fixture. The base should report `result: "red"`, receive the reply in the following frame and move about 151 mm in the first step. Cargo should exit nonzero with `READY_MOVEMENT_ASSERTION: captured stop must reach the first KCC step`. The fixed arm should report `result: "green"`, receive the reply in the first frame and remain within 0.1 mm. Its Cargo exit should be zero. Both arms should remain stationary in the second step. Missing output, a different failure marker or a mismatched arm is an invalid run.

`p10.hex` contains the complete 320-byte relay response. `previous.hex` contains the preceding movement protobuf. Preparation verifies both digests. The replay decodes the captured component bytes, LWW stamp, elapsed time and log into the typed response and sends it through the real tagged queue. It starts with one outstanding controller tick and a flat floor. The fixed arm opts the temporary native test world into the Web-only fence. It exercises the real fence without a browser. This replay establishes the effect of this publication order. It does not measure how often the order occurs in a Web session.
