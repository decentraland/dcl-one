#!/usr/bin/env python3
"""Stage externalized Explorer web assets into deploy/web/engine/assets/.

Reads WEB_EXTERNAL_PREFIXES and WEB_EMBEDDED_EXCEPTIONS directly from
crates/assets/src/policy.rs so the staged web file set stays strictly in sync
with the Rust build script and runtime allowlist.
"""
from __future__ import annotations

import argparse
from pathlib import Path
import re
import shutil

SOURCE = Path(__file__).resolve().parents[1]
ASSETS_SRC = SOURCE / 'crates/assets/src/assets'
POLICY_RS = SOURCE / 'crates/assets/src/policy.rs'
DEFAULT_OUT = SOURCE / 'deploy/web/engine/assets'
LFS_POINTER_PREFIX = b'version https://git-lfs'


def _strip_rust_comments(text: str) -> str:
    return re.sub(
        r'("(?:\\.|[^"\\])*")|//[^\n]*|/\*.*?\*/',
        lambda m: m.group(1) or '',
        text,
        flags=re.DOTALL,
    )


def parse_rust_str_slice(
    policy_text: str,
    name: str,
    *,
    policy_path: Path = POLICY_RS,
    allow_empty: bool = False,
) -> tuple[str, ...]:
    cleaned = _strip_rust_comments(policy_text)
    match = re.search(
        rf'pub\s+const\s+{re.escape(name)}\s*:\s*&\[&str\]\s*=\s*&\[(.*?)\];',
        cleaned,
        re.DOTALL,
    )
    if not match:
        raise RuntimeError(f'Missing {name} constant in {policy_path}')
    values = tuple(re.findall(r'"([^"]+)"', match.group(1)))
    if not values and not allow_empty:
        raise RuntimeError(f'Empty {name} constant in {policy_path}')
    return values


def load_policy(
    policy_path: Path = POLICY_RS,
) -> tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
    text = policy_path.read_text(encoding='utf-8')
    prefixes = parse_rust_str_slice(text, 'WEB_EXTERNAL_PREFIXES', policy_path=policy_path)
    exceptions = parse_rust_str_slice(
        text, 'WEB_EMBEDDED_EXCEPTIONS', policy_path=policy_path, allow_empty=True
    )
    forbidden = parse_rust_str_slice(
        text, 'FORBIDDEN_PREFIXES', policy_path=policy_path, allow_empty=True
    )
    return prefixes, exceptions, forbidden


def is_web_external(rel_path: str, prefixes: tuple[str, ...], exceptions: tuple[str, ...]) -> bool:
    return any(rel_path.startswith(prefix) for prefix in prefixes) and rel_path not in exceptions


def is_forbidden(rel_path: str, forbidden: tuple[str, ...]) -> bool:
    return any(rel_path.startswith(prefix) for prefix in forbidden)


def stage_web_assets(
    assets_src: Path = ASSETS_SRC,
    output_dir: Path = DEFAULT_OUT,
    policy_path: Path = POLICY_RS,
) -> list[str]:
    prefixes, exceptions, forbidden = load_policy(policy_path)
    if assets_src.is_symlink():
        raise RuntimeError(f'Refusing to read symlinked assets directory: {assets_src}')
    if not assets_src.is_dir():
        raise RuntimeError(f'Assets source directory does not exist: {assets_src}')
    if output_dir.is_symlink():
        raise RuntimeError(f'Refusing to write to symlinked output directory: {output_dir}')

    # Validate the entire source tree before modifying output_dir so a failure
    # leaves any previous staged output intact.
    src_root = assets_src.resolve()
    to_copy: list[tuple[Path, str]] = []
    for path in sorted(assets_src.rglob('*')):
        if path.is_symlink():
            raise RuntimeError(f'Symlinked asset is not allowed: {path}')
        if not path.is_file():
            continue
        if not path.resolve().is_relative_to(src_root):
            raise RuntimeError(f'Asset path escapes source root: {path}')
        rel = path.relative_to(assets_src).as_posix()
        if is_forbidden(rel, forbidden):
            raise RuntimeError(f'Forbidden dead asset found under {assets_src}: {rel}')
        if not is_web_external(rel, prefixes, exceptions):
            continue
        with path.open('rb') as stream:
            if stream.read(len(LFS_POINTER_PREFIX)) == LFS_POINTER_PREFIX:
                raise RuntimeError(
                    f'{path} is a Git LFS pointer, not the file; Explorer assets stay in plain git'
                )
        to_copy.append((path, rel))
    if not to_copy:
        raise RuntimeError(f'No externalized web assets matched policy under {assets_src}')

    if output_dir.exists():
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    for path, rel in to_copy:
        dest = output_dir / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)
    return [rel for _, rel in to_copy]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--assets-src', type=Path, default=ASSETS_SRC)
    parser.add_argument('--output', type=Path, default=DEFAULT_OUT)
    parser.add_argument('--policy', type=Path, default=POLICY_RS)
    args = parser.parse_args()
    staged = stage_web_assets(args.assets_src, args.output, args.policy)
    print(f'Staged {len(staged)} externalized web assets into {args.output}', flush=True)


if __name__ == '__main__':
    main()
