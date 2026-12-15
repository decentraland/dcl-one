"""Plan the standard CI target selection before linking integration test executables."""
import json
import os
from pathlib import Path
import subprocess
import sys


def package_args(selected_pkgs, metadata, active):
    """Build `-p ... --features ...` keeping the workspace selection's active feature set."""
    pkg_by_name = {pkg["name"]: pkg for pkg in metadata["packages"] if pkg["name"] in active}
    cmd = []
    features = set()
    for pkg in sorted(selected_pkgs):
        cmd += ["-p", pkg]
        manifest = pkg_by_name[pkg]
        declared = set(manifest.get("features", ()))
        for feat in active.get(pkg, ()):
            if feat != "default" and feat in declared:
                features.add(f"{pkg}/{feat}")
        for dep in manifest.get("dependencies", ()):
            dep_name = dep["name"]
            if dep.get("optional") or dep_name not in pkg_by_name:
                continue
            dep_key = dep.get("rename") or dep_name
            dep_declared = set(pkg_by_name[dep_name].get("features", ()))
            for feat in active.get(dep_name, ()):
                if feat in dep_declared:
                    features.add(f"{dep_key}/{feat}")
    if features:
        cmd += ["--features", ",".join(sorted(features))]
    return cmd


def scoped_selection(selected_targets, arguments, cwd=None):
    """Turn a workspace selection into a single `-p` Cargo target list for the given `(name, kind)` set."""
    metadata, active = workspace_state(arguments, cwd=cwd)
    target_to_pkg = {}
    all_lib_pkgs = set()
    for package in metadata["packages"]:
        name = package["name"]
        if name not in active:
            continue
        for target in package["targets"]:
            if len(target["kind"]) == 1 and target["test"]:
                kind, = target["kind"]
                target_to_pkg[target["name"], kind] = name
                if kind == "lib":
                    all_lib_pkgs.add(name)
    pkgs = set()
    libs = False
    filters = []
    for name, kind in sorted(selected_targets):
        pkg = target_to_pkg.get((name, kind))
        if pkg is None:
            return None
        pkgs.add(pkg)
        if kind == "lib":
            libs = True
        else:
            filters += [f"--{kind}", name]
    if libs and pkgs == all_lib_pkgs:
        return [*arguments, "--lib", *filters]
    cmd = package_args(pkgs, metadata, active)
    if libs:
        cmd.append("--lib")
    cmd.extend(filters)
    return cmd


def workspace_state(arguments, cwd=None):
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"], cwd=cwd))
    tree = subprocess.check_output(
        ["cargo", "tree", "--locked", *arguments, "--depth", "0", "--prefix", "none", "--color", "never",
         "--format", "{p}|{f}"], cwd=cwd, text=True)
    active = {}
    for line in tree.splitlines():
        if line.strip():
            package, enabled = line.rsplit("|", 1)
            active[package.split()[0]] = {f for f in enabled.split(",") if f}
    return metadata, active


def candidates(arguments):
    # Delegate custom package and target selections to the ordinary Cargo build.
    if len(arguments) % 2 != 1 or arguments[0] != "--workspace":
        return None
    if any(arg.startswith("-") for arg in arguments[2::2]):
        return None
    if set(arguments[1::2]) - {"--exclude", "--features"}:
        return None
    metadata, active = workspace_state(arguments)
    rows = []
    for package in metadata["packages"]:
        if package["name"] not in active:
            continue
        for target in package["targets"]:
            required = target.get("required-features", [])
            # Cargo also compiles examples during an unfiltered test build. Its package
            # feature list does not describe required features of dependencies.
            if target["kind"] == ["example"] or any("/" in feature for feature in required):
                return None
            if not target["test"]:
                if target["kind"] in (["bin"], ["lib"]):
                    return None
                continue
            if len(target["kind"]) != 1:
                return None
            kind, = target["kind"]
            if set(required) - active[package["name"]]:
                continue
            if kind not in ("test", "lib", "bin"):
                return None
            rows.append((os.path.relpath(target["src_path"]), kind, f"{kind}/{target['name']}"))
    if len({label for _, _, label in rows}) != len(rows):
        return None
    return rows


def commands(plan_path, inventory_path, extra_tests, arguments):
    """Build only the lib, bin and test targets assigned to this shard (plus extra inventory tests)."""
    selected = {line.split("\t", 1)[0] for line in Path(plan_path).read_text().splitlines() if line.strip()}
    inventory = [line.split("\t") for line in Path(inventory_path).read_text().splitlines() if line.strip()]
    label_to_key = {label: (src, kind) for src, kind, label in inventory}
    metadata, active = workspace_state(arguments)

    workspace_manifest = Path(metadata["workspace_root"]).resolve() / "Cargo.toml"
    root_pkg = None
    key_to_pkg = {}
    all_lib_pkgs = set()
    for package in metadata["packages"]:
        name = package["name"]
        if name not in active:
            continue
        if Path(package["manifest_path"]).resolve() == workspace_manifest:
            root_pkg = name
        for target in package["targets"]:
            if len(target["kind"]) == 1 and target["test"]:
                kind, = target["kind"]
                rel = os.path.relpath(target["src_path"])
                key_to_pkg[rel, kind] = name
                if kind == "lib":
                    all_lib_pkgs.add(name)

    lib_pkgs = set()
    bins = set()
    tests = set(extra_tests)
    for label in selected:
        kind, _, name = label.partition("/")
        if kind == "lib":
            lib_pkgs.add(key_to_pkg[label_to_key[label]])
        elif kind == "bin":
            bins.add(name)
        elif kind == "test":
            tests.add(name)

    invocations = []
    # When every active workspace lib is selected (e.g. a single-crate workspace), one invocation suffices.
    if lib_pkgs and lib_pkgs == all_lib_pkgs:
        cmd = [*arguments, "--lib"]
        for name in sorted(bins):
            cmd += ["--bin", name]
        for name in sorted(tests):
            cmd += ["--test", name]
        invocations.append(cmd)
        return invocations

    if lib_pkgs:
        # Build the shard's library test harnesses first so the longest `--lib (test)` units start
        # as soon as their own rlibs finish, rather than waiting behind every integration test link.
        # Including the workspace root package (when present) keeps Cargo's feature unification
        # identical to `--workspace` so the integration-test call reuses every rlib compiled here.
        if root_pkg in all_lib_pkgs and (lib_pkgs | {root_pkg}) != all_lib_pkgs:
            lib_pkgs.add(root_pkg)
        invocations.append([*package_args(lib_pkgs, metadata, active), "--lib"])

    if bins or tests:
        cmd = [*arguments]
        for name in sorted(bins):
            cmd += ["--bin", name]
        for name in sorted(tests):
            cmd += ["--test", name]
        invocations.append(cmd)

    return invocations


def resolve(plan, inventory, artifacts):
    def entries(filename):
        return [line.split("\t") for line in Path(filename).read_text().splitlines() if line.strip()]
    paths = {(src, kind): path for src, kind, path in entries(artifacts)}
    keys = {name: (src, kind) for src, kind, name in entries(inventory)}
    if extra := paths.keys() - set(keys.values()):
        raise ValueError(f"unexpected compiled targets: {sorted(extra)}")
    for line in Path(plan).read_text().splitlines():
        name, *suffix = line.split("\t", 1)
        resolved = paths[keys[name]]
        print(f"{resolved}\t{suffix[0]}" if suffix else resolved)


if __name__ == "__main__":
    if sys.argv[1] == "plan":
        for row in candidates(sys.argv[2:]) or ():
            print(*row, sep="\t")
    elif sys.argv[1] == "commands":
        sep = sys.argv.index("--")
        for cmd in commands(sys.argv[2], sys.argv[3], sys.argv[4:sep], sys.argv[sep + 1:]):
            print(json.dumps(cmd))
    elif sys.argv[1] == "resolve":
        resolve(*sys.argv[2:])
    else:
        sys.exit("expected plan, commands or resolve")
