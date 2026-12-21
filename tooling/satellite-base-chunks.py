#!/usr/bin/env python3
"""Stage the satellite map's 64 base chunks for a tile source, and check a published set.

The base chunks are the 8 by 8 grid of 512 px JPEGs the maps draw under the satellite tiles. A tile source
publishes them at `base/<version>/<col>,<row>.jpg` and names the version as `"base"` in its `manifest.json`,
beside `"sections"`. The node's `/satellite-maps/base/<version>/<col>,<row>.jpg` reads them through.

  stage   fetch the chunks from a source, check each, and write `base/<version>/` and `SHA256SUMS` under --out.
          The version names the content (`v1-<12 hex>`), so a changed set is a new version. Upload that folder to
          the tile source's prefix, then add `"base": "<version>"` to its `manifest.json`: stage prints both.
  verify  read a node's manifest and every chunk through its `/satellite-maps` and compare them with a staged set.

Requires Python 3.11+ and Pillow. Nothing is uploaded: publishing the folder is the bucket owner's step.
"""
import argparse
import hashlib
import io
import json
import re
import sys
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, urlopen

from PIL import Image

GRID = 8
CHUNK_PIXELS = 512
MAX_CHUNK_BYTES = 2 * 1024 * 1024
# The community's repository, the chunks the maps have drawn so far. Name a commit, not the moving branch, so the
# staged set can be made again. The default is the commit mirror nodes read under their pin (`NODE_POSTURE=mirror`,
# `SATELLITE_BASE_CHUNKS_COMMIT` in services/catalyst/config/src/posture.rs), so a set staged without `--ref` is the one
# the maps draw today.
DEFAULT_SOURCE = "https://media.githubusercontent.com/media/genesis-city/parcels/{ref}/maps/lod-0/3/{col}%2C{row}.jpg"
DEFAULT_REF = "62a56381989c6db753198e7e3e544e82a47050ab"
VERSION = re.compile(r"[A-Za-z0-9._-]{1,64}")


def fetch(url):
    with urlopen(Request(url), timeout=60) as response:
        body = response.read(MAX_CHUNK_BYTES + 1)
    if len(body) > MAX_CHUNK_BYTES:
        raise ValueError(f"{url}: larger than {MAX_CHUNK_BYTES} bytes")
    return body


def check_jpeg(body, where):
    """The chunk's bytes, if they are a JPEG of the size every chunk has."""
    if not body.startswith(b"\xff\xd8\xff"):
        raise ValueError(f"{where}: not a JPEG")
    with Image.open(io.BytesIO(body)) as image:
        if image.format != "JPEG" or image.size != (CHUNK_PIXELS, CHUNK_PIXELS):
            raise ValueError(f"{where}: {image.format} {image.size}, not a {CHUNK_PIXELS} px JPEG")
        image.load()
    return body


def cells():
    return [(col, row) for row in range(GRID) for col in range(GRID)]


def set_version(digests):
    """The version of a set: its content, so a changed chunk is a new version."""
    listing = "".join(f"{col},{row}:{digests[col, row]}\n" for col, row in sorted(digests))
    return "v1-" + hashlib.sha256(listing.encode()).hexdigest()[:12]


def stage(source, out):
    chunks = {}
    for col, row in cells():
        url = source.format(col=col, row=row)
        chunks[col, row] = check_jpeg(fetch(url), url)
    digests = {cell: hashlib.sha256(body).hexdigest() for cell, body in chunks.items()}
    version = set_version(digests)
    folder = out / "base" / version
    folder.mkdir(parents=True, exist_ok=True)
    for (col, row), body in chunks.items():
        (folder / f"{col},{row}.jpg").write_bytes(body)
    sums = "".join(f"{digests[cell]}  {cell[0]},{cell[1]}.jpg\n" for cell in sorted(digests))
    (folder / "SHA256SUMS").write_text(sums, encoding="utf-8", newline="\n")
    return version, folder, sum(map(len, chunks.values()))


def read_sums(folder):
    sums = {}
    for line in (folder / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ", 1)
        sums[name] = digest
    return sums


def verify(url, folder):
    """The problems found reading a set through the node at `url` (its `/satellite-maps` base), none when it is staged."""
    sums = read_sums(folder)
    manifest = json.loads(fetch(f"{url}/manifest.json"))
    version = manifest.get("base")
    if not isinstance(version, str) or not VERSION.fullmatch(version):
        return ["the manifest names no base set"]
    problems = []
    if folder.name != version:
        problems.append(f"the manifest names base {version!r}, the staged set is {folder.name!r}")
    for col, row in cells():
        name = f"{col},{row}.jpg"
        where = f"{url}/base/{version}/{col}%2C{row}.jpg"
        try:
            body = check_jpeg(fetch(where), where)
        except (URLError, OSError, ValueError) as error:
            problems.append(f"{name}: {error}")
            continue
        if hashlib.sha256(body).hexdigest() != sums.get(name):
            problems.append(f"{name}: differs from the staged chunk")
    return problems


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="action", required=True)
    stage_parser = sub.add_parser("stage")
    stage_parser.add_argument("--out", type=Path, required=True, help="folder that gets base/<version>/")
    stage_parser.add_argument("--ref", default=DEFAULT_REF, help="commit of the community repository (default: the one mirror nodes pin)")
    stage_parser.add_argument("--source", help="URL template with {col} and {row}, instead of the community repository")
    verify_parser = sub.add_parser("verify")
    verify_parser.add_argument("--url", required=True, help="the node's satellite maps base, e.g. https://dcl.dev/satellite-maps")
    verify_parser.add_argument("--staged", type=Path, required=True, help="the base/<version> folder stage wrote")
    args = parser.parse_args(argv)
    try:
        return run(args, parser)
    except (URLError, OSError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2


def run(args, parser):
    if args.action == "stage":
        source = args.source or DEFAULT_SOURCE.replace("{ref}", args.ref)
        if "{col}" not in source or "{row}" not in source:
            parser.error("--source needs {col} and {row}")
        version, folder, size = stage(source, args.out.resolve())
        print(f"staged 64 chunks, {size} bytes, in {folder}")
        print(f'upload {folder.name}/ to <tile source>/base/{folder.name}/, then add  "base": "{version}"  to its manifest.json')
        return 0
    problems = verify(args.url.rstrip("/"), args.staged.resolve())
    for problem in problems:
        print(problem, file=sys.stderr)
    print("the node serves the staged set" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
