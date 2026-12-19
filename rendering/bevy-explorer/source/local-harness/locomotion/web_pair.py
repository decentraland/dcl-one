"""Build a single SDK7 track and serve its immutable bytes to both Web clients."""

from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import subprocess
import sys
import threading
from urllib.parse import urlsplit

from sources import BASE, HERE, PINS, SOURCE, git


def scene(store, out, layers, pnpm, node):
    workspace = out / "track"
    (workspace / "src").mkdir(parents=True)
    for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json", ".dclignore"):
        data = git(store, "show", f"{BASE}:{SOURCE.as_posix()}/movement-scene/{name}").stdout
        (workspace / name).write_bytes(data)
    exporter = out / "scene-export.mjs"
    exporter.write_bytes(git(store, "show", f"{BASE}:{SOURCE.as_posix()}/scripts/scene-export.mjs").stdout)
    track = (HERE / "web/track.ts").read_text(encoding="utf-8")
    (workspace / "src/index.ts").write_text(track.replace("__LAYERS__", str(layers)), encoding="utf-8")
    metadata = {
        "ecs7": True, "runtimeVersion": "7", "main": "bin/game.js",
        "display": {"title": "Locomotion Track", "description": f"Flat track with {layers} transparent planes"},
        "scene": {"base": "20,40", "parcels": [f"{x},{z}" for x in range(20, 28) for z in range(40, 48)]},
        "spawnPoints": [{"name": "track-centre", "default": True, "position": {"x": 64, "y": 0, "z": 64},
                         "cameraTarget": {"x": 64, "y": 1.5, "z": 96}}],
        "requiredPermissions": [], "featureToggles": {"portableExperiences": "enabled"},
    }
    (workspace / "scene.json").write_text(json.dumps(metadata), encoding="utf-8")
    (workspace / "main.crdt").write_bytes(b"")
    export = out / "export"
    with (out / "track.log").open("wb") as log:
        for command in ([pnpm, "install", "--frozen-lockfile"],
                        [node, exporter, workspace, "track", export, "--baseUrl", "../"]):
            subprocess.run(command, cwd=workspace, stdout=log, stderr=subprocess.STDOUT, check=True)
    urn, = json.loads((export / "track/about").read_bytes())["configurations"]["scenesUrn"]
    cid = entity_id(urn)
    entity = json.loads((export / cid).read_bytes())
    if not any(item["file"] == metadata["main"] for item in entity["content"]):
        raise ValueError("The track has no compiled entry point")
    return export, cid, entity


@contextmanager
def realm(export, cid, entity, layers):
    profile = f"pressure-{layers}" if layers else "quiet"
    allowed = {cid, *(item["hash"] for item in entity["content"])}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, status, value=b""):
            binary = isinstance(value, bytes)
            data = value if binary else json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/octet-stream" if binary else "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        def do_OPTIONS(self):
            self.reply(204)

        def do_GET(self):
            path = urlsplit(self.path).path.rstrip("/")
            if path == f"/{profile}/about":
                zone = "https://peer.decentraland.zone"
                self.reply(200, {
                    "healthy": True, "acceptingUsers": True,
                    "configurations": {"realmName": f"LocomotionTrack-{profile}", "networkId": 11155111,
                                       "globalScenesUrn": [], "spawnCoordinates": ["24,44"],
                                       "scenesUrn": [f"urn:decentraland:entity:{cid}?=&baseUrl={origin}/contents/"]},
                    "content": {"healthy": True, "publicUrl": f"{url}/content"},
                    "bff": {"healthy": True, "publicUrl": f"{zone}/bff"},
                    "lambdas": {"healthy": True, "publicUrl": f"{zone}/lambdas"},
                    "comms": {"healthy": True, "protocol": "v3", "fixedAdapter": "offline:offline"},
                })
            elif path in (f"/{profile}/content/entities/active", f"/{profile}/entities/active"):
                self.reply(200, [{**entity, "id": cid}])
            elif (match := re.search(r"/contents/(baf[a-z2-7]+)$", path)) and match[1] in allowed:
                self.reply(200, (export / match[1]).read_bytes())
            else:
                self.reply(404)

        do_HEAD = do_POST = do_GET

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        origin = f"http://127.0.0.1:{server.server_port}"
        url = f"{origin}/{profile}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield url
        finally:
            server.shutdown()
            thread.join()


def entity_id(urn):
    match = re.fullmatch(r"urn:decentraland:entity:(baf[a-z2-7]+)(?:\?.*)?", urn)
    if not match:
        raise ValueError("Invalid scene entity URN")
    return match[1]


def identity(app):
    wasm = app / "engine/pkg/webgpu_build_bg.wasm"
    about = app / "movement-scene/static/MovementScene/about"
    urn, = json.loads(about.read_bytes())["configurations"]["scenesUrn"]
    cid = entity_id(urn)
    entity = json.loads((about.parents[1] / cid).read_bytes())
    game, = [item["hash"] for item in entity["content"] if item["file"] == "bin/game.js"]
    if not re.fullmatch(r"baf[a-z2-7]+", game):
        raise ValueError("Invalid movement script CID")
    with wasm.open("rb") as stream:
        return {"engineSha256": hashlib.file_digest(stream, "sha256").hexdigest(), "controllerCid": cid,
                "scriptSha256": hashlib.sha256((about.parents[1] / game).read_bytes()).hexdigest()}


def pair(args, store, out, pnpm, node):
    apps = {"base": args.web_base.resolve(strict=True), "fixed": args.web_fixed.resolve(strict=True)}
    builds = {arm: identity(path) for arm, path in apps.items()}
    if all(builds["base"][key] == builds["fixed"][key] for key in ("engineSha256", "scriptSha256")):
        raise ValueError("Both inputs have the same engine and movement scene")
    if args.web_sources:
        expected = {"base": git(store, "rev-parse", BASE + "^{tree}").stdout.decode().strip(),
                    "fixed": PINS["combinedTree"]}
        for arm, app in apps.items():
            root = (args.web_sources / arm).resolve(strict=True)
            if git(root, "write-tree").stdout.decode().strip() != expected[arm]:
                raise ValueError(f"{arm} source index differs from the pinned tree")
            git(root, "diff", "--quiet", "--")
            subprocess.run([sys.executable, root / "tooling/play-artifact.py", "verify", app,
                            "--root", root], cwd=root, check=True)
            builds[arm]["verifiedTree"] = expected[arm]
            builds[arm]["optimized"] = json.loads((app / "sites-play.json").read_bytes())["optimized"]
        if builds["base"]["optimized"] != builds["fixed"]["optimized"]:
            raise ValueError("Use the same optimization mode in both builds")
    export, cid, entity = scene(store, out, args.layers, pnpm, node)
    result = {"builds": builds, "sceneCid": cid, "layers": args.layers, "targetFps": args.fps, "arms": {},
              "provenance": "verified trees" if args.web_sources else "caller-supplied exports"}
    with realm(export, cid, entity, args.layers) as url:
        for arm, app in apps.items():
            dest = out / arm
            command = [node, HERE / "web/browser.mjs", "--app", app, "--realm", url, "--arm", arm,
                       "--out", dest, "--fps", str(args.fps)]
            if args.chrome:
                command.extend(["--chrome", args.chrome.resolve(strict=True)])
            if args.headed:
                command.append("--headed")
            code = subprocess.run(command, cwd=out).returncode
            report = json.loads((dest / "report.json").read_bytes())
            if report["arm"] != arm or report["schemaVersion"] != 1 or report["platform"] != "web":
                raise ValueError(f"Bad browser report for {arm}")
            if code != {"pass": 0, "fail": 2, "inconclusive": 3, "error": 1}[report["status"]]:
                raise ValueError(f"Browser result and exit code disagree for {arm}")
            result["arms"][arm] = report
    return result


def compare(web):
    """Keep environment validity, hardware observations and behavioral verdicts separate."""
    arms = web["arms"]
    before, after = arms["base"], arms["fixed"]
    if "error" in (before["status"], after["status"]):
        web["comparison"] = {"status": "error", "reason": "See per-arm errors"}
        return 1
    issues = []
    for arm, report in arms.items():
        env = report["environment"]
        if (env["sceneCid"] != web["sceneCid"] or env["targetFps"] != web["targetFps"]
                or env["controllerCid"] != web["builds"][arm]["controllerCid"]):
            issues.append(f"{arm} scene, controller or requested cap did not match")
    for key in ("adapter", "viewport", "headed", "realmProfile", "chromeVersion"):
        if before["environment"][key] != after["environment"][key]:
            issues.append(f"Different {key}")
    if issues:
        web["comparison"] = {"status": "inconclusive", "reasons": issues}
        return 3
    timings = {arm: report["metrics"]["frameTimeMs"] for arm, report in arms.items()}
    delta = {key: timings["fixed"][key] - timings["base"][key] for key in ("p50", "p95", "max")}
    checks = {arm: {row["id"]: row["status"] for row in report["checks"]} for arm, report in arms.items()}
    table = {key: {arm: rows.get(key, "missing") for arm, rows in checks.items()}
             for key in sorted(set(checks["base"]) | set(checks["fixed"]))}
    status = ("fail" if after["status"] == "fail" else
              "inconclusive" if any(v in ("missing", "inconclusive") for row in table.values()
                                    for v in row.values()) or not table else "pass")
    web["comparison"] = {"status": status, "checks": table, "preTapeFrameTimeMs": timings,
                         "fixedMinusBaseMs": delta}
    print("Pre-tape frame intervals (ms):", timings)
    for key, row in table.items():
        print(f"{key}: {row['base']} -> {row['fixed']}")
    return {"pass": 0, "fail": 2, "inconclusive": 3}[status]
