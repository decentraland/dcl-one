#!/usr/bin/env python3
"""Select affected Catalyst workspace crates for pull-request Rust tests and clippy.

Computes the transitive reverse-dependency closure of touched workspace crates from
services/catalyst/Cargo.toml and its member manifests (including target-specific deps,
workspace dependency renames, and cross-crate Rust path references), with no Cargo/Nix
required so it runs in the lightweight `changes` job. Always fails open to the full
workspace outside pull requests, when ci:full-tests is set, or when any shared/global
input, manifest, build script, deleted file, or Rust-referenced path outside crates changes.

  python3 tooling/catalyst-crate-select.py --base HEAD^1 --head HEAD
"""
import argparse
import collections
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parents[1]
GLOBAL_PREFIXES = (
    "services/catalyst/Cargo.lock",
    "services/catalyst/Cargo.toml",
    "services/catalyst/clippy.toml",
    "services/catalyst/rust-toolchain",
    "services/catalyst/.cargo/",
    "services/catalyst/tests/fixtures/",
    ".cargo/",
    "schemas/",
    "library/protocol/",
    "library/catalyst-api/",
    "library/vendor/rusty_enet/",
    "flake.nix",
    "flake.lock",
    "Makefile",
    "DATABASE.md",
    "infra/dev/",
    "infra/packages/",
    "infra/containers/",
    "tooling/",
    ".github/workflows/development.yml",
)
MAX_SELECT_RATIO = 0.75
RE_CRATE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")
RE_RS_LINE_COMMENT = re.compile(r"(?m)//.*$")
RE_QUOTED_CRATE_PATH = re.compile(
    r'"/?((?:services/catalyst|library/dcl-[A-Za-z0-9_-]+|apps/dcl-scene-cli)(?:/[A-Za-z0-9_.*@+-]+)*)"'
)
RE_MANIFEST_REL_PATH = re.compile(
    r'CARGO_MANIFEST_DIR"[^;]{0,120}?"(/?\.\.(?:/[A-Za-z0-9_.*@+-]+)*)"'
)
RE_MANIFEST_PARENT = re.compile(r'CARGO_MANIFEST_DIR"[^;]{0,120}?\.parent\(\)')
RE_INCLUDE_REL = re.compile(r'include_(?:str|bytes)!\s*\(\s*"(\.\./[^"]+)"')


def load_module(filename, module_name):
    spec = importlib.util.spec_from_file_location(module_name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def excluded_node_crates():
    return frozenset(load_module("dev-regressions.py", "dev_regressions").EXCLUDED_PACKAGES)


def load_dev_ci():
    return load_module("dev-ci.py", "dev_ci")


def load_ci_paths():
    return load_module("ci_paths.py", "ci_paths")


def _extract_dep_names(table, ws_dep_pkg):
    names = set()
    if not isinstance(table, dict):
        return names
    for dep_key, dep_val in table.items():
        if isinstance(dep_val, dict):
            if "package" in dep_val:
                names.add(dep_val["package"])
            elif dep_val.get("workspace") is True:
                names.add(ws_dep_pkg.get(dep_key, dep_key))
            else:
                names.add(dep_key)
        else:
            names.add(dep_key)
    return names


def workspace_metadata(root=ROOT):
    """Return (pkg_dir, rdeps, ts_crates) for every workspace member of services/catalyst."""
    ws_root = root / "services/catalyst"
    root_toml = tomllib.loads((ws_root / "Cargo.toml").read_text(encoding="utf-8"))
    ws_cfg = root_toml.get("workspace", {})
    members = ws_cfg.get("members", [])
    excludes = {
        (ws_root / ex).resolve()
        for ex in ws_cfg.get("exclude", [])
    }
    ws_dep_pkg = {}
    for dep_key, dep_val in (ws_cfg.get("dependencies") or {}).items():
        if isinstance(dep_val, dict) and "package" in dep_val:
            ws_dep_pkg[dep_key] = dep_val["package"]
        else:
            ws_dep_pkg[dep_key] = dep_key

    manifest_paths = [ws_root / "Cargo.toml"]
    seen_manifests = {(ws_root / "Cargo.toml").resolve()}
    for member in members:
        cands = sorted(ws_root.glob(f"{member}/Cargo.toml")) if "*" in member else [ws_root / member / "Cargo.toml"]
        for cand in cands:
            resolved = cand.resolve()
            if not resolved.is_file() or resolved in seen_manifests:
                continue
            member_dir = resolved.parent
            if any(member_dir == ex or ex in member_dir.parents for ex in excludes):
                continue
            seen_manifests.add(resolved)
            manifest_paths.append(resolved)

    pkg_dir = {}
    deps = {}
    ts_crates = set()
    for mp in manifest_paths:
        data = tomllib.loads(mp.read_text(encoding="utf-8"))
        pkg = data.get("package")
        if not pkg or "name" not in pkg:
            continue
        name = pkg["name"]
        rel = os.path.relpath(mp.parent.resolve(), root.resolve()).replace(os.sep, "/")
        pkg_dir[name] = rel
        if "ts" in (data.get("features") or {}):
            ts_crates.add(name)
        pkg_deps = set()
        for section in ("dependencies", "dev-dependencies", "build-dependencies"):
            pkg_deps |= _extract_dep_names(data.get(section), ws_dep_pkg)
        for target_tbl in (data.get("target") or {}).values():
            if isinstance(target_tbl, dict):
                for section in ("dependencies", "dev-dependencies", "build-dependencies"):
                    pkg_deps |= _extract_dep_names(target_tbl.get(section), ws_dep_pkg)
        deps[name] = pkg_deps

    names = set(pkg_dir)
    rdeps = collections.defaultdict(set)
    for name, pkg_deps in deps.items():
        for dep in pkg_deps:
            if dep in names:
                rdeps[dep].add(name)
    return pkg_dir, rdeps, ts_crates


def collect_cross_crate_path_refs(root, pkg_dir):
    """Return (specific_refs, dir_observers) for cross-crate path reads in .rs files.

    - specific_refs: {ref_path: set(crates)} for quoted repo paths (with or without leading `/`,
      e.g. concat!(env!("DCL_ONE_ROOT"), "/services/...")), CARGO_MANIFEST_DIR relative paths into
      another crate, and cross-crate include_str!/include_bytes! paths.
    - dir_observers: {dir_prefix: set(crates)} for crates whose tests scan a parent workspace
      directory (e.g. Path::new(env!("CARGO_MANIFEST_DIR")).join("..")). Those crates must have
      their own tests run when any file under dir_prefix changes without expanding reverse_closure.
    """
    specific_refs = collections.defaultdict(set)
    dir_observers = collections.defaultdict(set)
    resolved_root = root.resolve()
    for crate_name, rel_dir in pkg_dir.items():
        search_roots = (
            [root / rel_dir / "src", root / rel_dir / "tests"]
            if rel_dir == "services/catalyst"
            else [root / rel_dir]
        )
        crate_root = (root / rel_dir).resolve()
        for base in search_roots:
            if not base.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = [d for d in dirnames if d not in ("target", "node_modules", ".git")]
                for fn in filenames:
                    if not fn.endswith(".rs"):
                        continue
                    fp = Path(dirpath) / fn
                    txt = fp.read_text(encoding="utf-8", errors="replace")
                    has_repo_path = (
                        "services/catalyst" in txt
                        or "library/dcl-" in txt
                        or "apps/dcl-scene-cli" in txt
                    )
                    has_manifest = "CARGO_MANIFEST_DIR" in txt
                    has_include = "include_str!" in txt or "include_bytes!" in txt
                    if not (has_repo_path or has_manifest or has_include):
                        continue
                    code_only = RE_RS_LINE_COMMENT.sub("", txt)
                    if has_repo_path:
                        for m in RE_QUOTED_CRATE_PATH.finditer(code_only):
                            ref_path = m.group(1).rstrip(".")
                            if ref_path == "services/catalyst":
                                dir_observers[ref_path].add(crate_name)
                                continue
                            target_crate = crate_of_path(ref_path, pkg_dir)
                            if target_crate is None:
                                for name, d in pkg_dir.items():
                                    if ref_path == d:
                                        target_crate = name
                                        break
                            if target_crate and target_crate != crate_name:
                                specific_refs[ref_path].add(crate_name)
                    if has_manifest:
                        for m in RE_MANIFEST_REL_PATH.finditer(code_only):
                            rel_target = m.group(1).lstrip("/")
                            norm = os.path.normpath(os.path.join(rel_dir, rel_target)).replace(os.sep, "/")
                            if norm in (".", "services", "services/catalyst", "library", "apps"):
                                dir_observers[norm].add(crate_name)
                            elif crate_of_path(norm, pkg_dir) != crate_name:
                                specific_refs[norm].add(crate_name)
                        if RE_MANIFEST_PARENT.search(code_only):
                            parent = os.path.dirname(rel_dir)
                            if parent:
                                dir_observers[parent].add(crate_name)
                    if has_include:
                        for m in RE_INCLUDE_REL.finditer(code_only):
                            resolved = (fp.parent / m.group(1)).resolve()
                            try:
                                rel_target = resolved.relative_to(resolved_root).as_posix()
                            except ValueError:
                                continue
                            if not resolved.is_relative_to(crate_root):
                                specific_refs[rel_target].add(crate_name)
    return specific_refs, dir_observers


def reverse_closure(starts, rdeps):
    out, todo = set(starts), list(starts)
    while todo:
        cur = todo.pop()
        for parent in rdeps.get(cur, ()):
            if parent not in out:
                out.add(parent)
                todo.append(parent)
    return out


def crate_of_path(path, pkg_dir):
    # Match longest directory prefix first so services/catalyst/<member>/ beats services/catalyst/.
    for name, rel_dir in sorted(pkg_dir.items(), key=lambda item: -len(item[1])):
        if path.startswith(rel_dir + "/"):
            if rel_dir == "services/catalyst" and not path.startswith(("services/catalyst/src/", "services/catalyst/tests/")):
                return None
            return name
    return None


def git_changed_files(root, base, head):
    ref = base or "HEAD^1"
    out = subprocess.check_output(
        ["git", "diff", "--name-status", "--no-renames", "-z", ref, head, "--"],
        cwd=root, text=True, timeout=60,
    )
    tokens = [t for t in out.split("\0") if t]
    changed, deleted = [], []
    i = 0
    while i + 1 < len(tokens):
        status, path = tokens[i], tokens[i + 1]
        i += 2
        changed.append(path)
        if status.startswith("D"):
            deleted.append(path)
    return changed, deleted


def select_crates(changed, deleted=(), root=ROOT, event="pull_request", full_label=False,
                  rust_refs=None):
    if event not in ("pull_request", "local"):
        return {"mode": "full", "packages": [], "reason": f"{event} event runs full workspace"}
    if full_label:
        return {"mode": "full", "packages": [], "reason": "ci:full-tests label requested full workspace"}
    if not changed:
        return {"mode": "full", "packages": [], "reason": "no changed files to compare"}

    pkg_dir, rdeps, ts_crates = workspace_metadata(root)
    specific_refs, dir_observers = collect_cross_crate_path_refs(root, pkg_dir)
    excluded_crates = excluded_node_crates()
    testable = sorted(set(pkg_dir) - excluded_crates)
    ws_prefixes = tuple(sorted({d + "/" for d in pkg_dir.values()} | {"services/catalyst/", "library/dcl-"}))
    non_docs = set(load_ci_paths().non_documentation(changed))

    # Check global inputs first (including root files like DATABASE.md that Rust tests include_str!),
    # then ignore pure documentation paths unless referenced by Rust.
    for p in changed:
        if any(p.startswith(g) for g in GLOBAL_PREFIXES):
            return {"mode": "full", "packages": [], "reason": f"global Rust input changed: {p}"}
        if p not in non_docs:
            if rust_refs and any(p == r or p.startswith(r + "/") for r in rust_refs):
                return {"mode": "full", "packages": [], "reason": f"Rust source references changed doc: {p}"}
            continue
        base_name = os.path.basename(p)
        if base_name in ("Cargo.toml", "Cargo.lock", "build.rs") or "rust-toolchain" in base_name:
            return {"mode": "full", "packages": [], "reason": f"Cargo manifest or build script changed: {p}"}

    for p in deleted:
        if p.startswith(ws_prefixes):
            return {"mode": "full", "packages": [], "reason": f"deleted file in Rust scope: {p}"}

    touched = set()
    observers = set()
    for p in changed:
        if p not in non_docs:
            continue
        crate = crate_of_path(p, pkg_dir)
        if crate is not None:
            touched.add(crate)
            for ref_path, ref_crates in specific_refs.items():
                if p == ref_path or p.startswith(ref_path + "/") or ref_path.startswith(p + "/"):
                    touched |= ref_crates
            for dir_prefix, obs_crates in dir_observers.items():
                if dir_prefix == "." or p == dir_prefix or p.startswith(dir_prefix + "/"):
                    observers |= obs_crates
        elif p.startswith(ws_prefixes):
            return {"mode": "full", "packages": [], "reason": f"unmapped file in Rust scope: {p}"}
        elif rust_refs and any(p == r or p.startswith(r + "/") for r in rust_refs):
            return {"mode": "full", "packages": [], "reason": f"Rust source references external path: {p}"}

    if not touched:
        return {"mode": "full", "packages": [], "reason": "no workspace crate files changed"}

    code_closure = reverse_closure(touched, rdeps)
    affected = sorted((code_closure | observers) - excluded_crates)
    if not affected:
        return {"mode": "full", "packages": [], "reason": "only excluded crates touched; keep full workspace"}

    if testable and (len(affected) / len(testable)) >= MAX_SELECT_RATIO:
        return {
            "mode": "full",
            "packages": [],
            "reason": f"{len(affected)}/{len(testable)} crates affected (>= {int(MAX_SELECT_RATIO*100)}%); running full workspace",
        }

    clippy_packages = sorted(code_closure)
    clippy_ts_packages = sorted(code_closure & ts_crates)
    if not all(RE_CRATE_NAME.fullmatch(p) for p in (*affected, *clippy_packages, *clippy_ts_packages)):
        return {"mode": "full", "packages": [], "reason": "unexpected crate name format; running full workspace"}
    return {
        "mode": "selected",
        "packages": affected,
        "clippy_packages": clippy_packages,
        "clippy_ts_packages": clippy_ts_packages,
        "total": len(testable),
        "reason": f"selected {len(affected)} of {len(testable)} Catalyst crates ({', '.join(affected)})",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=os.environ.get("BASE_SHA", ""))
    parser.add_argument("--head", default=os.environ.get("GITHUB_SHA", "HEAD"))
    parser.add_argument("--event", default=os.environ.get("GITHUB_EVENT_NAME", "local"))
    parser.add_argument("--full-label", action="store_true",
                        default=os.environ.get("CI_FULL_TESTS_LABEL") == "true")
    args = parser.parse_args()

    try:
        if args.event not in ("pull_request", "local") or args.full_label:
            result = select_crates([], (), ROOT, args.event, args.full_label)
        else:
            changed, deleted = git_changed_files(ROOT, args.base, args.head)
            rust_refs = load_dev_ci().rust_source_references(args.head)
            result = select_crates(changed, deleted, ROOT, args.event, args.full_label, rust_refs=rust_refs)
    except Exception as exc:
        result = {"mode": "full", "packages": [], "reason": f"conservative fallback: {exc}"}

    selected = result["mode"] == "selected"
    packages_str = " ".join(result["packages"]) if selected else ""
    clippy_str = " ".join(result.get("clippy_packages", ())) if selected else ""
    if not selected:
        clippy_ts_str = ""
    elif result.get("clippy_ts_packages"):
        clippy_ts_str = " ".join(result["clippy_ts_packages"])
    else:
        clippy_ts_str = "none"
    print(json.dumps(result, sort_keys=True))
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write(f"Rust crate selection: {result['reason']}.\n")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            out.write(f"rust-packages={packages_str}\n")
            out.write(f"clippy-packages={clippy_str}\n")
            out.write(f"clippy-ts-packages={clippy_ts_str}\n")


if __name__ == "__main__":
    main()
