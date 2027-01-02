"""Plan the standard CI target selection before linking test executables."""
import json
import os
from pathlib import Path
import subprocess
import sys


def candidates(arguments):
    # Delegate custom package and target selections to the ordinary Cargo build.
    if len(arguments) % 2 != 1 or arguments[0] != "--workspace":
        return None
    if any(arg.startswith("-") for arg in arguments[2::2]):
        return None
    if set(arguments[1::2]) - {"--exclude", "--features"}:
        return None
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"]))
    tree = subprocess.check_output(
        ["cargo", "tree", "--locked", *arguments, "--depth", "0", "--prefix", "none", "--color", "never",
         "--format", "{p}|{f}"], text=True)
    active = {}
    for line in tree.splitlines():
        if line.strip():
            package, enabled = line.rsplit("|", 1)
            active[package.split()[0]] = set(enabled.split(","))
    rows = []
    for package in metadata["packages"]:
        if package["name"] not in active:
            continue
        for target in package["targets"]:
            required = target.get("required-features", [])
            # Clippy checks ordinary examples with --all-targets. An example
            # opted into tests still needs the ordinary Cargo build.
            if target["kind"] == ["example"] and not target["test"]:
                continue
            # The package feature list does not describe dependency features.
            if any("/" in feature for feature in required):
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


def exclusions(arguments, needed):
    # Keep the root, binary packages and shared library workspaces as feature
    # roots. Only prune Catalyst libraries whose tests all belong elsewhere.
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"]))
    feature_owners = {feature.split("/", 1)[0]
                      for flag, value in zip(arguments, arguments[1:]) if flag == "--features"
                      for feature in value.replace(",", " ").split() if "/" in feature}
    omitted = []
    for package in metadata["packages"]:
        name = package["name"]
        # Every shard checks the comms inventory. Keeping its proptest
        # dependency also preserves the target-side tempfile feature set.
        if not name.startswith("catalyst-") or name == "catalyst-comms" or name in arguments or name in feature_owners:
            continue
        targets = package["targets"]
        if any(kind == "bin" or f"{kind}/{target['name']}" in needed
               for target in targets for kind in target["kind"]):
            continue
        omitted.extend(["--exclude", name])

    def features(extra):
        tree = subprocess.check_output(
            ["cargo", "tree", "--locked", *arguments, *extra, "--prefix", "none",
             "--color", "never", "--format", "{p}|{f}"], text=True)
        result = {}
        for line in tree.splitlines():
            if "|" in line:
                package, enabled = line.removesuffix(" (*)").rsplit("|", 1)
                result.setdefault(package, set()).add(enabled)
        return result

    # Dropping a dev-dependency can change feature unification even for
    # retained packages. Only allow complete package removals.
    if not omitted:
        return []
    original = features([])
    if any(original.get(package) != enabled for package, enabled in features(omitted).items()):
        print("catalyst-test: retaining workspace packages to preserve features", file=sys.stderr)
        return []
    return omitted


def resolve(plan, inventory, artifacts):
    def entries(filename):
        return [line.split("\t") for line in Path(filename).read_text().splitlines()]
    paths = {(src, kind): path for src, kind, path in entries(artifacts)}
    keys = {name: (src, kind) for src, kind, name in entries(inventory)}
    if extra := paths.keys() - set(keys.values()):
        raise ValueError(f"unexpected compiled targets: {sorted(extra)}")
    for line in Path(plan).read_text().splitlines():
        name, *suffix = line.split("\t", 1)
        resolved = paths[keys[name]]
        print(f"{resolved}\t{suffix[0]}" if suffix else resolved)


def batches(line):
    """Subdivide one assignment. Each process exit lets the next sweep reclaim its databases."""
    path, _, spec = line.partition("\tslice=")
    target = Path(path).name.rsplit("-", 1)[0]
    groups = {
        "catalyst_shop": 32, "catalyst_builder": 16, "catalyst_comms": 24,
        "catalyst_social": 16, "catalyst_content": 12, "catalyst_explore": 16,
        "catalyst_worlds": 8, "node_1": 6, "node_2": 6, "node_3": 6,
    }.get(target)
    if not groups:
        yield line
        return
    part, total = map(int, (spec or "1/1").split("/"))
    # The original stride is total. Every new starting point belongs to that same shard.
    for offset in range(groups):
        yield f"{path}\tslice={part + offset * total}/{total * groups}"


def local_batches(lines):
    """Start storage while the other workers still have standalone binaries to run."""
    queue = [entry for line in lines for entry in batches(line.rstrip("\n"))]
    # Keep this reorder on the three-worker CI queue where it was measured.
    # Reordering on two workers can extend the tail instead.
    if os.environ.get("CATALYST_TEST_JOBS") != "3":
        return queue
    # The storage tests take about 40s on Linux. Changing the allocation weight
    # would also move unrelated Cargo targets to different shards. Only reorder
    # the tail after the last slice, leaving the expensive batches untouched.
    tail = max((i + 1 for i, entry in enumerate(queue) if "\tslice=" in entry), default=0)
    for i in range(tail, len(queue)):
        if Path(queue[i]).name.rsplit("-", 1)[0] == "catalyst_storage":
            queue.insert(tail, queue.pop(i))
            break
    return queue


def probe(function, *args):
    # Empty stdout selects the ordinary Cargo build for plan and no extra
    # exclusions for exclude. The build and artifact checks still have to pass.
    try:
        return function(*args) or []
    except (subprocess.CalledProcessError, json.JSONDecodeError) as error:
        print(f"catalyst-test: Cargo probe failed, retaining workspace packages: {error}", file=sys.stderr)
        return []


if __name__ == "__main__":
    if sys.argv[1] == "plan":
        for row in probe(candidates, sys.argv[2:]):
            print(*row, sep="\t")
    elif sys.argv[1] == "exclude":
        separator = sys.argv.index("--", 2)
        for argument in probe(exclusions, sys.argv[2:separator], set(sys.argv[separator + 1:])):
            print(argument)
    elif sys.argv[1] == "batches":
        for entry in local_batches(sys.stdin):
            print(entry)
    elif sys.argv[1] == "resolve":
        resolve(*sys.argv[2:])
    else:
        sys.exit("expected plan, exclude or resolve")
