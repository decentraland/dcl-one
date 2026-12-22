#!/usr/bin/env python3
"""Install the Ready movement regression in a clean, disposable checkout."""

import argparse
import hashlib
import json
import subprocess
from pathlib import Path

REVISIONS = {
    "base": (
        "8a27d338e72be93c7ac129ca98d8def52a4b75ec",
        "docs(adr): Pulse is the online authority (#4282)",
    ),
    "fixed": (
        "2e03fe7a3bb544516f035ff253d3d03084059aed",
        "merge: isolate the extra movement pass from scene message delivery",
    ),
}
CAPTURES = {
    "p10.hex": "cd64a8e85cc9bc8f1c852ac49a0d746eb63f968cd8e19a19d6795e76c96c5cf3",
    "previous.hex": "ca74775a7d51d1b0387dbeea9fb8d9d6bc87bde4632095e7899f6952300066be",
}
ENGINE = Path("rendering/bevy-explorer/source")
RUNNER = ENGINE / "crates/scene_runner/src"
INPUT = ENGINE / "crates/user_input/src"
TEST = "avatar_movement::ready_replay_test::captured_stop_is_selected_before_the_first_kcc_step"
SOURCE = Path(__file__).resolve().parent


def git(checkout: Path, *args: str) -> str:
    return subprocess.check_output(
        ["git", "-C", str(checkout), "--no-optional-locks", *args],
        text=True,
        encoding="utf-8",
    ).strip()


def prepare(checkout: Path, arm: str) -> list[str]:
    if not checkout.is_absolute():
        raise ValueError("--checkout must be absolute")
    checkout = checkout.resolve(strict=True)
    if Path(git(checkout, "rev-parse", "--show-toplevel")).resolve() != checkout:
        raise ValueError("--checkout must name the root of the isolated checkout")
    revision, subject = REVISIONS[arm]
    if git(checkout, "rev-parse", "HEAD") != revision:
        raise ValueError(f"{arm} requires exact commit {revision} {subject}")
    if git(checkout, "status", "--porcelain", "--untracked-files=normal"):
        raise ValueError("--checkout must be clean")

    def destination(relative: Path) -> Path:
        path = checkout / relative
        if not path.resolve().is_relative_to(checkout) or not path.parent.is_dir():
            raise ValueError(f"unexpected checkout path {relative}")
        return path

    originals: dict[Path, bytes] = {}
    new_files: dict[Path, bytes] = {}

    def append_module(relative: Path, declaration: bytes) -> None:
        path = destination(relative)
        old = path.read_bytes()
        if declaration.splitlines()[-1] in old:
            raise ValueError(f"unexpected harness declaration in {relative}")
        newline = b"\r\n" if b"\r\n" in old else b"\n"
        originals[path] = old.rstrip(b"\r\n") + newline * 2 + declaration.replace(b"\n", newline) + newline

    def add_file(relative: Path, content: bytes) -> None:
        path = destination(relative)
        if path.exists() or path.is_symlink():
            raise ValueError(f"would overwrite {relative}")
        new_files[path] = content

    template = (SOURCE / "scene_probe.rs.in").read_text(encoding="utf-8")
    if arm == "fixed":
        markers = {
            "PLATFORM_RESOURCE": "#[derive(Resource)]\npub(crate) struct AllowNativeFixture;",
            "REQUEST_FIELD": "last_controller_request: None,",
            "INIT_LATE": "app.init_resource::<crate::late_movement::LateMovement>()\n        .insert_resource(AllowNativeFixture);",
            "TRACK_DISPATCH": """world.resource_scope(
        |world, mut late: Mut<crate::late_movement::LateMovement>| {
            let context = world.get::<RendererSceneContext>(owner).unwrap();
            late.track_dispatch(owner, context, world.resource::<SceneUpdates>(), dt);
        },
    );""",
            "LATE_PASS": """world.resource_scope(|world, mut scene_loop: Mut<SceneLoopSchedule>| {
        crate::late_movement::run(world, &mut scene_loop.schedule);
    });""",
        }
        path = destination(RUNNER / "late_movement.rs")
        original = path.read_bytes()
        gate = b'if !cfg!(target_arch = "wasm32") || !world.contains_resource::<PortableScenes>() {'
        if original.count(gate) != 1:
            raise ValueError("the fixed arm's Web gate has changed")
        originals[path] = original.replace(
            gate,
            b'if (!cfg!(target_arch = "wasm32") && !world.contains_resource::<crate::ready_replay_probe::AllowNativeFixture>()) || !world.contains_resource::<PortableScenes>() {',
        )
    else:
        markers = {
            "PLATFORM_RESOURCE": "",
            "REQUEST_FIELD": "",
            "INIT_LATE": "",
            "TRACK_DISPATCH": "let _ = dt;",
            "LATE_PASS": "let _ = world;",
        }
    for name, value in {"ARM": arm, **markers}.items():
        token = f"@{name}@"
        if template.count(token) != 1:
            raise ValueError(f"expected exactly one {token} marker")
        template = template.replace(token, value)

    append_module(RUNNER / "lib.rs", b"#[doc(hidden)]\npub mod ready_replay_probe;")
    append_module(
        INPUT / "avatar_movement.rs",
        b'#[cfg(test)]\n#[path = "ready_replay_test.rs"]\nmod ready_replay_test;',
    )
    add_file(RUNNER / "ready_replay_probe.rs", template.encode())
    add_file(INPUT / "ready_replay_test.rs", (SOURCE / "replay_test.rs").read_bytes())
    for name, expected in CAPTURES.items():
        contents = (SOURCE / name).read_bytes()
        if hashlib.sha256(bytes.fromhex(contents.decode("ascii"))).hexdigest() != expected:
            raise ValueError(f"capture digest does not match {name}")
        add_file(INPUT / f"captured_ready_{name}", contents)

    for path, content in new_files.items():
        with path.open("xb") as target:
            target.write(content)
    for path, content in originals.items():
        path.write_bytes(content)
    return [path.relative_to(checkout).as_posix() for path in [*originals, *new_files]]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, required=True)
    parser.add_argument("--arm", choices=REVISIONS, required=True)
    args = parser.parse_args()
    try:
        files = prepare(args.checkout, args.arm)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"{error}\n")
    print(json.dumps({"arm": args.arm, "test": TEST, "files": files}))


if __name__ == "__main__":
    main()
