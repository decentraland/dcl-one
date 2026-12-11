#!/usr/bin/env python3
"""Install a pinned test fixture in a disposable Explorer checkout."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess


BASE = "8a27d338e72be93c7ac129ca98d8def52a4b75ec"
SOURCE = Path("rendering/bevy-explorer/source")
HARNESS = SOURCE / "local-harness/locomotion"
POINTER = SOURCE / "crates/scene_runner/src/update_scene/pointer_results.rs"
INPUT = SOURCE / "crates/input_manager/src/lib.rs"
VERTICAL = SOURCE / "movement-scene/src/vertical.ts"
JUMP_TEST = SOURCE / "movement-scene/test/short-jump.test.ts"
JUMP_ENTRY = JUMP_TEST.with_name("locomotion-short-jump.test.ts")

BASE_BLOBS = {
    INPUT: "320a6ac1c23cfbe3f3bfeab63ec01c59e350799d",
    POINTER: "4b1d68aa548e5ee038b317d4880e7169858f6dcc",
    VERTICAL: "9f512d3eacd9d9b8f190acebf7f1e279d959b405",
}
FIXED_BLOBS = {
    "keyboard": {
        INPUT: "a5b7b6d3f198591cb05868d1b665332a8faed98f",
        POINTER: "687764d49773b84b3d7bbb42a323216c0d7695d4",
    },
    "jump": {
        VERTICAL: "eaea4fc0996b2e1d473f9790991ed278aa20bead",
        JUMP_TEST: "1c729178e0a1d024d0a5df2dc22c5588925790bf",
    },
}

RUST_ANCHOR = "mod pointer_target_tests {\n"
RUST_INCLUDE = f'''    mod locomotion_keyboard_repro {{
        use super::{{
            notch_world, send_action_events, Action, CommonInputAction, CursorLocks, InputAction,
            MonotonicTimestamp, PbPointerEventsResult, PointerActionTarget, PointerEventLog,
            PointerEventType, PointerTarget, ProximityCandidates, RendererSceneContext,
            SceneComponentId, SceneEntityId, WalkToggle,
        }};
        use bevy::{{
            diagnostic::FrameCount,
            ecs::schedule::IntoScheduleConfigs,
            input::{{keyboard::KeyboardInput, ButtonState}},
            prelude::{{ButtonInput, Entity, Events, GlobalTransform, KeyCode, MouseButton,
                Schedule, Time, With, World}},
        }};

        include!(concat!(env!("DCL_ONE_ROOT"), "/{HARNESS.as_posix()}/keyboard.rs"));
    }}

'''


def repo(value):
    path = Path(value)
    if not path.is_absolute():
        raise ValueError(f"Expected an absolute checkout path: {value}")
    return path.resolve(strict=True)


def confined(root, relative):
    path = root / relative
    if not path.resolve().is_relative_to(root):
        raise ValueError(f"Checkout path escapes its root: {relative.as_posix()}")
    return path


def read(root, relative):
    return confined(root, relative).read_bytes().decode("utf-8").replace("\r\n", "\n")


def replace_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError(f"Expected one pinned fixture anchor: {old.strip()!r}")
    return text.replace(old, new, 1)


def uninstrument(text):
    if RUST_INCLUDE in text:
        return replace_once(text, RUST_ANCHOR + RUST_INCLUDE, RUST_ANCHOR)
    return text


def blob(text):
    data = text.encode("utf-8")
    header = f"blob {len(data)}\0".encode("ascii")
    return hashlib.sha1(header + data, usedforsecurity=False).hexdigest()


def check_arm(root, case, arm):
    head = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--verify", "HEAD"],
        capture_output=True, check=True, text=True,
    ).stdout.strip()
    if head != BASE:
        raise ValueError(f"Checkout HEAD must be the pinned common base, got {head}")
    expected = BASE_BLOBS.copy()
    if arm == "fixed":
        expected.update(FIXED_BLOBS[case])
    for path, want in expected.items():
        source = read(root, path)
        got = blob(uninstrument(source) if path == POINTER else source)
        if got != want:
            raise ValueError(f"Unexpected {case} {arm} Git blob at {path}: {got}, expected {want}")
    if JUMP_TEST not in expected and confined(root, JUMP_TEST).exists():
        raise ValueError("The Jump regression source belongs only in the isolated Jump fixed arm")


KEYBOARD_MARKER = '''
fn check_edges(scenario: &str, observed: &[(InputAction, PointerEventType)],
    expected: &[(InputAction, PointerEventType)]) {
    let pairs = |rows: &[(InputAction, PointerEventType)]| rows.iter()
        .map(|(action, state)| [format!("{action:?}"), format!("{state:?}")])
        .collect::<Vec<_>>();
    println!("LOCOMOTION_RESULT {}", serde_json::json!({
        "case": "keyboard", "scenario": scenario, "ok": observed == expected,
        "observed": pairs(observed), "expected": pairs(expected),
    }));
    assert_eq!(observed, expected, "ordered root CRDT keyboard edges for {scenario}");
}
'''


def keyboard_fixture(fixed):
    start = fixed.index("    fn movement_input_rig()")
    end = fixed.index("    #[test]\n    fn the_pointer_passes_a_scenes_collider", start)
    fixture = fixed[start:end]
    fixture = replace_once(fixture, '''            assert_eq!(
                delivered,
                [(action, PetDown), (action, PetUp)].repeat(3),
                "{key:?}"
            );''', '''            check_edges(&format!("{key:?}"), &delivered,
                &[(action, PetDown), (action, PetUp)].repeat(3));''')
    fixture = replace_once(fixture, '''        assert_eq!(
            delivered,
            [
                (IaForward, PetDown),''', '''        check_edges(
            "cross-action", &delivered,
            &[
                (IaForward, PetDown),''')
    return fixture + KEYBOARD_MARKER


JUMP_ASSERTION = '''  await apexOver(10)
  await step(0.12, [down, up])
  const held = inputSystem.isPressed(jump)
  const sawDown = inputSystem.isTriggered(jump, down)
  const sawUp = inputSystem.isTriggered(jump, up)
  const firstLiftM = await step()
  const firstRequestedY = requested.y
  const apexM = await apexOver(100)
  const landingY = Transform.get(player).position.y
  const heldAfter = inputSystem.isPressed(jump)
  const ok = sawDown && sawUp && !held && !heldAfter && firstLiftM > 0 &&
    apexM >= 0.9 && apexM <= 1.15 && landingY < 0.001
  console.log('LOCOMOTION_RESULT ' + JSON.stringify({
    case: 'jump', scenario: 'closed-root-tap', ok, sawDown, sawUp, held, heldAfter,
    inputBatchSeconds: 0.12, firstLiftM, firstRequestedY, apexM, landingY,
  }))
  assert.ok(sawDown && sawUp && !held, 'both Jump edges reached the SDK with Jump released')
  assert.ok(firstLiftM > 0, `the released tap should have launched, got ${firstLiftM} m`)
  assert.ok(apexM >= 0.9 && apexM <= 1.15, `expected a short Jump apex, got ${apexM} m`)
  assert.ok(landingY < 0.001 && !heldAfter, 'the released tap should land and remain released')
})
'''


def jump_fixture(fixed):
    anchor = "  await t.test('a jump pressed and released between updates launches once', async () => {\n"
    fixture = fixed[:fixed.index(anchor)]
    return replace_once(fixture, "test('Jump triggers and held state follow the scene action stream', async (t) => {",
                        "test('Locomotion short Jump reproduction', async () => {") + JUMP_ASSERTION


def write(root, relative, text, *, generated=True):
    path = confined(root, relative)
    data = text.encode("utf-8")
    if path.exists():
        if path.read_bytes() == data:
            return
        if generated:
            raise ValueError(f"Refusing to overwrite an existing fixture: {relative.as_posix()}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", required=True, type=repo)
    parser.add_argument("--case", required=True, choices=("keyboard", "jump"))
    parser.add_argument("--arm", required=True, choices=("base", "fixed"))
    parser.add_argument("--fixed-source", required=True, type=repo)
    args = parser.parse_args()
    try:
        check_arm(args.checkout, args.case, args.arm)
        check_arm(args.fixed_source, args.case, "fixed")
        if args.case == "keyboard":
            fixture = keyboard_fixture(uninstrument(read(args.fixed_source, POINTER)))
            entry = HARNESS / "keyboard.rs"
            pointer = uninstrument(read(args.checkout, POINTER))
            instrumented = replace_once(pointer, RUST_ANCHOR, RUST_ANCHOR + RUST_INCLUDE)
            if b"\r\n" in confined(args.checkout, POINTER).read_bytes():
                instrumented = instrumented.replace("\n", "\r\n")
            write(args.checkout, entry, fixture)
            write(args.checkout, POINTER, instrumented, generated=False)
        else:
            entry = JUMP_ENTRY
            write(args.checkout, entry, jump_fixture(read(args.fixed_source, JUMP_TEST)))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"prepare: {error}\n")
    print("LOCOMOTION_PREPARED " + json.dumps({"case": args.case, "arm": args.arm,
          "base": BASE, "entry": entry.as_posix()}))


if __name__ == "__main__":
    main()
