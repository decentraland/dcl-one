#!/usr/bin/env python3
"""Offline, inventory-bound transfer into the node's publication directories.

No bucket discovery, generation, cache management or production configuration.
See docs/data-migration.md for the snapshot and stopped-writer prerequisites.
"""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import urllib.parse
import urllib.request
import zipfile


FAMILIES = ("asset-bundles", "imposters")
CHUNK = 1024 * 1024
DOCUMENT_CAP = 4 * CHUNK


def require(condition, message):
    if not condition:
        raise ValueError(message)


def plain_path(key):
    require(isinstance(key, str) and 0 < len(key) <= 4096, "invalid relative path")
    require(not any(ord(c) < 32 or ord(c) == 127 for c in key)
            and "\\" not in key and len(key.split("/")) <= 8
            and all(p and not p.startswith(".") for p in key.split("/")),
            "unsafe relative path")
    return key


def checked_path(root, key, mkdir=False):
    """Stopped writers and operator-owned roots exclude concurrent path changes."""
    target = root / plain_path(key)
    for part in [*reversed(target.parents), target]:
        require(not part.is_symlink(), "symbolic links are not supported")
    if mkdir:
        for parent in reversed(target.parents):
            if not parent.exists():
                parent.mkdir()
                sync_directory(parent.parent)
    return target


def open_regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "expected a regular file")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def digest(stream, size, output=None):
    total = 0
    checksum = hashlib.sha256()
    while block := stream.read(min(CHUNK, size - total + 1)):
        total += len(block)
        require(total <= size, "file exceeds inventory size")
        checksum.update(block)
        if output:
            output.write(block)
    require(total == size, "file is shorter than inventory size")
    return checksum.hexdigest()


def check_bytes(path, entry):
    with open_regular(path) as stream:
        require(digest(stream, entry["size"]) == entry["sha256"], "SHA-256 differs from inventory")


def load_inventory(path):
    document = json.loads(path.read_text())
    require(isinstance(document, dict), "inventory must be a JSON object")
    require(type(document.get("schema_version")) is int and document["schema_version"] == 1,
            "unsupported inventory schema")
    for field in ("snapshot", "scope"):
        require(isinstance(document.get(field), str) and document[field].strip(),
                f"inventory needs {field}")
    require(isinstance(document.get("entries"), list) and document["entries"], "empty inventory")
    entries = {}
    for entry in document["entries"]:
        require(isinstance(entry, dict), "inventory entry must be a JSON object")
        family, key = entry["family"], plain_path(entry["key"])
        require(family in FAMILIES, "unsupported file family")
        plain_path(entry["source"])
        require(type(entry["size"]) is int and entry["size"] > 0, "invalid file size")
        require(isinstance(entry["sha256"], str)
                and re.fullmatch(r"[0-9a-f]{64}", entry["sha256"]), "invalid SHA-256")
        if family == "asset-bundles":
            require(re.match(r"^(v[0-9]+|LOD|manifest)/", key)
                    and not any(c in key for c in "%?#"), "unsupported bundle key")
            require(not re.fullmatch(r"v[0-9]+/assets", key), "bundle key has no object name")
        else:
            realm = entry.get("realm")
            require(isinstance(realm, str) and realm
                    and not any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in realm), "invalid realm")
            encoded = urllib.parse.quote(realm, safe="-_.~")
            require(len(encoded) <= 255 and not encoded.startswith("."), "invalid realm directory")
            prefix = f"realms/{encoded}/"
            require(key.startswith(prefix), "imposter key does not match its realm")
            match = re.fullmatch(r"([0-5])/(-?[0-9]+),(-?[0-9]+)\.([0-9]+)\.zip", key[len(prefix):])
            require(match is not None, "invalid imposter tile")
            level, x, y, crc = map(int, match.groups())
            require(0 < crc < 2**32 and all(-2**31 <= n < 2**31 and n % (2**level) == 0
                                          for n in (x, y)), "invalid imposter coordinates or CRC")
            require(key == f"{prefix}{level}/{x},{y}.{crc}.zip", "noncanonical imposter key")
        identity = (family, key)
        require(identity not in entries, "duplicate destination key")
        entries[identity] = entry
    return document, entries


def dependencies(entry, path):
    """Match the publication reader's successful-manifest dependency rule."""
    require(entry["size"] <= DOCUMENT_CAP, "manifest exceeds 4 MiB")
    check_bytes(path, entry)
    with open_regular(path) as stream:
        manifest = json.load(stream)
    return dependency_keys(entry, manifest)


def dependency_keys(entry, manifest):
    stem = entry["key"].removeprefix("manifest/").removesuffix(".json")
    entity, separator, platform = stem.rpartition("_")
    require(entry["key"].endswith(".json") and entity and separator and platform
            and "/" not in entity and not entity.startswith("."), "invalid manifest key")
    require(isinstance(manifest, dict) and type(manifest.get("exitCode")) is int
            and manifest["exitCode"] in (0, 12), "not a successful manifest")
    version = manifest.get("version")
    require(isinstance(version, str) and re.fullmatch(r"v[0-9]+", version), "invalid manifest version")
    files = manifest.get("files")
    require(isinstance(files, list) and files, "manifest has no files")
    result = []
    for file in files:
        plain_path(file)
        require("/" not in file and not any(c in file for c in "%?#"), "invalid manifest file")
        result.append([("asset-bundles", f"{version}/assets/{file}"),
                       ("asset-bundles", f"{version}/{entity}/{file}")])
    return result


def check_archive(entry, path):
    filename = entry["key"].rsplit("/", 1)[1]
    coords, crc, _ = filename.split(".")
    required = (f"{coords}-spec.json", f"{coords}.boimp", f"{coords}-floor.boimp")
    with open_regular(path) as stream, zipfile.ZipFile(stream) as archive:
        names = archive.namelist()
        require(len(names) == len(set(names)), "duplicate archive members")
        require(all(name in names for name in required), "incomplete imposter archive")
        require(archive.getinfo(required[0]).file_size <= DOCUMENT_CAP, "imposter spec exceeds 4 MiB")
        spec = json.loads(archive.read(required[0]))
        require(isinstance(spec, dict) and type(spec.get("crc")) is int
                and spec["crc"] == int(crc), "imposter spec CRC differs")
        # Read every member to check ZIP CRCs without extracting or buffering archives.
        total = 0
        for info in archive.infolist():
            require(info.compress_type == zipfile.ZIP_STORED, "export must contain stored ZIP members")
            total += info.file_size
            require(total <= entry["size"], "archive members exceed inventory size")
            with archive.open(info) as member:
                while member.read(CHUNK):
                    pass


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_one(source, destination, entry):
    if destination.exists():
        check_bytes(destination, entry)
        sync_directory(destination.parent)
        return "kept"
    fd, name = tempfile.mkstemp(prefix=".transfer-", dir=destination.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "wb") as output, open_regular(source) as stream:
            require(digest(stream, entry["size"], output) == entry["sha256"], "SHA-256 differs from inventory")
            os.fchmod(output.fileno(), 0o644)
            output.flush()
            os.fsync(output.fileno())
        try:
            os.link(temporary, destination)  # Never replace a conflicting key, including a manifest.
        except FileExistsError:
            check_bytes(destination, entry)
        sync_directory(destination.parent)
        return "copied"
    finally:
        temporary.unlink(missing_ok=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("destination redirected instead of serving its publication")


def verify_http(inventory, base_url):
    """Byte acceptance against a separately started node; never fetch source URLs."""
    parsed = urllib.parse.urlsplit(base_url)
    require(parsed.scheme in ("http", "https") and parsed.netloc and parsed.path in ("", "/") and not parsed.username
            and not parsed.password and not parsed.query and not parsed.fragment,
            "base URL must be an HTTP(S) origin without credentials, query or fragment")
    document, entries = load_inventory(inventory)
    report = {"snapshot": document["snapshot"], "scope": document["scope"],
              "required": len(entries), "verified": 0, "errors": []}
    opener = urllib.request.build_opener(NoRedirect())
    good, manifests = set(), {}
    for identity, entry in entries.items():
        try:
            is_manifest = identity[0] == "asset-bundles" and identity[1].startswith("manifest/")
            if is_manifest:
                require(entry["size"] <= DOCUMENT_CAP, "manifest exceeds 4 MiB")
            prefix = "/ab-cdn/" if identity[0] == "asset-bundles" else "/bvimposters/imposters/"
            # The realm directory is already encoded once; the HTTP path encodes it again.
            url = base_url.rstrip("/") + prefix + urllib.parse.quote(entry["key"], safe="/,-_.~")
            request = urllib.request.Request(url, headers={"Accept-Encoding": "identity", "Cache-Control": "no-cache"})
            with opener.open(request, timeout=30) as response:
                require(response.status == 200, "destination did not return 200")
                require(response.headers.get("Content-Encoding", "identity") == "identity",
                        "destination changed the byte encoding")
                buffer = io.BytesIO() if is_manifest else None
                require(digest(response, entry["size"], buffer) == entry["sha256"], "HTTP SHA-256 differs from inventory")
                if is_manifest:
                    manifests[identity] = dependency_keys(entry, json.loads(buffer.getvalue()))
            good.add(identity)
            report["verified"] += 1
        except (OSError, ValueError, KeyError, TypeError) as error:
            report["errors"].append({"family": identity[0], "key": identity[1], "error": str(error)})
    for identity, groups in manifests.items():
        if not all(any(candidate in good for candidate in alternatives) for alternatives in groups):
            report["errors"].append({"family": identity[0], "key": identity[1], "error": "HTTP manifest dependencies incomplete"})
    return report


def transfer(inventory, roots, source=None):
    document, entries = load_inventory(inventory)
    report = {"snapshot": document["snapshot"], "scope": document["scope"],
              "required": len(entries), "copied": 0, "kept": 0, "verified": 0, "errors": []}
    for family in {family for family, _ in entries}:
        require(family in roots and roots[family].is_absolute() and roots[family].is_dir(),
                f"{family} needs an existing absolute publication directory")
    all_roots = [roots[f].resolve() for f in {f for f, _ in entries}]
    if source:
        require(source.is_absolute() and source.is_dir(), "export needs an existing absolute directory")
        all_roots.append(source.resolve())
    for i, left in enumerate(all_roots):
        for right in all_roots[i + 1:]:
            require(not (left.is_relative_to(right) or right.is_relative_to(left)), "roots must not overlap")

    manifests = []
    ordinary = []
    for identity, entry in entries.items():
        (manifests if identity[0] == "asset-bundles" and identity[1].startswith("manifest/")
         else ordinary).append((identity, entry))

    # All manifest dependencies must belong to this inventory, even if extra files exist at the target.
    plans = {}
    for identity, entry in manifests:
        try:
            root = source if source else roots[entry["family"]]
            path = checked_path(root, entry["source"] if source else entry["key"])
            plans[identity] = dependencies(entry, path)
            require(all(any(candidate in entries for candidate in alternatives)
                        for alternatives in plans[identity]), "manifest dependency omitted from inventory")
        except (OSError, ValueError, KeyError, TypeError) as error:
            report["errors"].append({"family": identity[0], "key": identity[1], "error": str(error)})
    if report["errors"]:
        return report

    good = set()
    for identity, entry in ordinary + manifests:
        if identity in plans:
            if report["errors"] or not all(any(candidate in good for candidate in alternatives)
                                           for alternatives in plans[identity]):
                report["errors"].append({"family": identity[0], "key": identity[1],
                                         "error": "manifest withheld: required transfer incomplete"})
                continue
        try:
            destination = checked_path(roots[entry["family"]], entry["key"], mkdir=bool(source))
            if source:
                origin = checked_path(source, entry["source"])
                if entry["family"] == "imposters":
                    check_bytes(origin, entry)
                    check_archive(entry, origin)
                report[copy_one(origin, destination, entry)] += 1
            check_bytes(destination, entry)
            if entry["family"] == "imposters":
                check_archive(entry, destination)
            report["verified"] += 1
            good.add(identity)
        except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, RuntimeError) as error:
            report["errors"].append({"family": identity[0], "key": identity[1], "error": str(error)})
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("copy", "verify", "verify-http"))
    parser.add_argument("--inventory", type=Path, required=True)
    parser.add_argument("--from-dir", type=Path)
    parser.add_argument("--asset-bundles-dir", type=Path)
    parser.add_argument("--imposters-dir", type=Path)
    parser.add_argument("--base-url", help="destination origin for verify-http")
    parser.add_argument("--offline", action="store_true", help="assert all target writers and collectors are stopped")
    args = parser.parse_args()
    if args.command == "copy" and (not args.offline or args.from_dir is None):
        parser.error("copy requires --offline and --from-dir")
    if args.command != "copy" and args.from_dir:
        parser.error("verification checks the destination without its source")
    if (args.command == "verify-http") != bool(args.base_url):
        parser.error("verify-http requires --base-url; other commands do not use it")
    roots = {family: value for family, value in zip(FAMILIES, (args.asset_bundles_dir, args.imposters_dir)) if value}
    try:
        report = (verify_http(args.inventory, args.base_url) if args.command == "verify-http" else
                  transfer(args.inventory, roots, args.from_dir if args.command == "copy" else None))
    except (OSError, ValueError, KeyError, TypeError) as error:
        report = {"errors": [{"error": str(error)}]}
    print(json.dumps(report, sort_keys=True))
    return 1 if report["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
