"""Materialize immutable before/after inputs without modifying the caller's checkout."""

import json
import os
from pathlib import Path
import subprocess

HERE = Path(__file__).resolve().parent
SOURCE = Path("rendering/bevy-explorer/source")
PINS = json.loads((HERE / "pins.json").read_text(encoding="utf-8"))
BASE = PINS["base"].split()[0]
CASES = PINS["cases"]
UPSTREAM = "https://github.com/decentraland/dcl-one.git"


def git(root, *args, data=None, check=True):
    return subprocess.run(
        ["git", "-C", root, *args], input=data, stdout=subprocess.PIPE,
        env={**os.environ, "GIT_LFS_SKIP_SMUDGE": "1"}, check=check,
    )


def cache(repo, out, cases):
    # The local clone is only an object provider. Ignore dirty files and local branches.
    store = out / "objects"
    git(repo, "clone", "--no-checkout", "--shared", "--quiet", "--", repo, store)
    revisions = [PINS["base"]]
    for case in cases:
        revisions.extend(CASES[case].values())
    for item in dict.fromkeys(revisions):
        sha, title = item.split(" ", 1)
        if git(store, "cat-file", "-e", sha + "^{commit}", check=False).returncode:
            print("Fetching", item, flush=True)
            git(store, "fetch", "--no-tags", "--depth=1", UPSTREAM, sha)
        if git(store, "log", "-1", "--format=%H %s", sha).stdout.decode().strip() != item:
            raise ValueError(f"Unexpected revision for {title}")
    return store


def checkout(store, dest, fixes=()):
    dest.parent.mkdir(parents=True, exist_ok=True)
    git(store, "clone", "--quiet", "--no-checkout", "--shared", "-c", "core.autocrlf=false",
        "--", store, dest)
    git(dest, "remote", "set-url", "origin", UPSTREAM)
    if tuple(fixes) == ("ready",):
        # This delta already starts at BASE. The replay checks a clean fixed HEAD.
        if CASES["ready"]["parent"].split()[0] != BASE:
            raise ValueError("The replay needs a fixed revision directly based on the control")
        git(dest, "checkout", "--quiet", "--detach", CASES["ready"]["tip"].split()[0])
        return git(dest, "write-tree").stdout.decode().strip()
    git(dest, "checkout", "--quiet", "--detach", BASE)
    for case in fixes:
        parent = CASES[case]["parent"].split()[0]
        tip = CASES[case]["tip"].split()[0]
        patch = git(store, "diff", "--no-ext-diff", "--no-textconv", "--no-color",
                    "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/",
                    parent, tip).stdout
        if not patch:
            raise ValueError(f"Missing delta for {case}")
        git(dest, "apply", "--index", "-", data=patch)
    tree = git(dest, "write-tree").stdout.decode().strip()
    if tuple(fixes) == tuple(CASES) and tree != PINS["combinedTree"]:
        raise ValueError("Combined source tree differs from the pinned tree")
    return tree


def prepare_web(store, out):
    trees = {}
    for arm, fixes in (("base", ()), ("fixed", CASES)):
        dest = out / arm
        trees[arm] = checkout(store, dest, fixes)
        print(f"{arm} sources: {dest}", flush=True)
    return trees
