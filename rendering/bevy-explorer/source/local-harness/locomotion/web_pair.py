"""Build a single SDK7 track and serve its immutable bytes to both Web clients."""

from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import shutil
from statistics import median
import subprocess
import sys
import threading
from urllib.parse import urlsplit

from sources import BASE, HERE, PINS, SOURCE, git

EXIT = {"pass": 0, "fail": 2, "inconclusive": 3, "error": 1}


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
            result["arms"][arm] = browse(args, node, app, url, arm, out / arm)
    return result


def browse(args, node, app, url, arm, dest, *extra):
    command = [node, HERE / "web/browser.mjs", "--app", app, "--realm", url, "--arm", arm,
               "--out", dest, "--fps", str(args.fps), *extra]
    if args.chrome:
        command.extend(["--chrome", args.chrome.resolve(strict=True)])
    if args.headed:
        command.append("--headed")
    code = subprocess.run(command, cwd=dest.parent).returncode
    report = json.loads((dest / "report.json").read_bytes())
    if report["arm"] != arm or report["schemaVersion"] != 1 or report["platform"] != "web":
        raise ValueError(f"Bad browser report for {arm}")
    if code != EXIT[report["status"]]:
        raise ValueError(f"Browser result and exit code disagree for {arm}")
    return report


def pair_tape(args, store, out, pnpm, node, web, save):
    """Play a repeated tape on one build, or on both in alternating order."""
    apps = {"base": args.web_base.resolve(strict=True)}
    if args.web_fixed:
        apps["fixed"] = args.web_fixed.resolve(strict=True)
    builds = {}
    for arm, app in apps.items():
        builds[arm] = identity(app)
        manifest = json.loads((app / "sites-play.json").read_bytes())
        for name, digest in manifest["files"].items():
            with (app / name).open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                    raise ValueError(f"{arm}: {name} differs from the build's own manifest")
        builds[arm].update(revision=manifest.get("build_revision"), optimized=manifest.get("optimized"))
    if len(builds) == 2:
        part, name = ("engineSha256", "engine") if args.tape == "held" else ("scriptSha256", "movement scene")
        if builds["base"][part] == builds["fixed"][part]:
            raise ValueError(f"Both inputs have the same {name}")
        if builds["base"]["optimized"] != builds["fixed"]["optimized"]:
            raise ValueError("Use the same optimization mode in both builds")
    export, cid, entity = scene(store, out, args.layers, pnpm, node)
    web.update(tape=args.tape, builds=builds, sceneCid=cid, layers=args.layers, targetFps=args.fps, runs=[])
    with realm(export, cid, entity, args.layers) as url:
        for turn in range(args.rounds):
            for arm in list(apps)[::-1 if turn % 2 else 1]:
                dest = out / f"{arm}-{turn + 1}"
                report = browse(args, node, apps[arm], url, arm, dest, "--tape", args.tape, "--attempts", str(args.attempts))
                # Chrome has exited. Its profile is half a gigabyte of downloaded content.
                shutil.rmtree(dest / "chrome-profile", ignore_errors=True)
                web["runs"].append({"arm": arm, "round": turn + 1, "report": report})
                save()


def setup_issues(web):
    """Reasons the runs of a repeated tape cannot be compared with each other or with what was asked for."""
    runs = web["runs"]
    environments = {json.dumps([run["report"]["environment"][key] for key in
                    ("adapter", "viewport", "headed", "chromeVersion", "sceneCid", "targetFps")]) for run in runs}
    issues = ["The runs used different browsers, devices or scenes"] if len(environments) > 1 else []
    for run in runs:
        env = run["report"]["environment"]
        if (env["sceneCid"] != web["sceneCid"] or env["targetFps"] != [int(fps) for fps in web["targetFps"].split(",")]
                or env["controllerCid"] != web["builds"][run["arm"]]["controllerCid"]):
            issues.append(f"{run['arm']}-{run['round']}: the scene, controller or requested caps did not match")
    return issues


def compare_held(web):
    """The answer per key and frame rate: attempts where the avatar stopped while the key was held."""
    runs = web["runs"]
    if any(run["report"]["status"] == "error" for run in runs):
        web["comparison"] = {"status": "error", "reason": "See per-run errors"}
        return 1
    rows = [{**row, "arm": run["arm"], "round": run["round"]} for run in runs for row in run["report"]["metrics"]["held"]]
    table = {}
    for row in rows:
        cell = table.setdefault(f"{row['kind']}-{row['code']}-{row['fps']}fps", {}).setdefault(
            row["arm"], {"attempts": 0, "valid": 0, "stopped": 0, "dipped": 0, "kept": 0, "excluded": {},
                         "unclean": 0, "stoppedExcluded": 0,
                         "moved": [], "speed": [], "standing": [], "stopMs": [], "orders": {}})
        cell["attempts"] += 1
        cell["unclean"] += not row["cleanStart"]
        if row["validity"] not in ("one-frame", "valid"):
            cell["excluded"][row["validity"]] = cell["excluded"].get(row["validity"], 0) + 1
            # The key was down here too. Only a HUD that claims the keyboard may stop the avatar.
            cell["stoppedExcluded"] += row.get("outcome") == "stopped" and row["validity"] != "keyboard-claimed"
            continue
        cell["valid"] += 1
        cell[row["outcome"]] += 1
        if row["expectedM"]:
            cell["moved"].append(row["movedM"] / row["expectedM"])
        cell["speed"].append(row["endRequestedMps"])
        cell["standing"].append(row["standingMs"])
        if row.get("order"):
            cell["orders"][row["order"]] = cell["orders"].get(row["order"], 0) + 1
        if row["kind"] == "ordinary":
            cell["stopMs"].append(row["stopAfterMs"])
    for cells in table.values():
        for cell in cells.values():
            stops = cell.pop("stopMs")
            moved = cell.pop("moved")
            cell["movedShare"] = median(moved) if moved else None
            cell["endRequestedMps"] = median(cell.pop("speed")) if cell["valid"] else None
            cell["standingMs"] = median(cell.pop("standing")) if cell["valid"] else None
            if stops:  # ordinary holds only
                cell["stopAfterMs"] = None if None in stops else median(stops)
    frames = {f"{run['arm']}-{run['round']}": run["report"]["metrics"]["frames"] for run in runs}
    totals = {arm: {key: sum(cells[arm][key] for name, cells in table.items() if name.startswith("notch") and arm in cells)
                    for key in ("attempts", "valid", "stopped", "dipped")} for arm in web["builds"]}
    tested = "fixed" if "fixed" in web["builds"] else "base"
    issues = setup_issues(web)
    for name, cells in table.items():
        ordinary = name.startswith("ordinary")
        for arm, cell in cells.items():
            # Nothing should disturb an ordinary hold. The other cases lose attempts to timing.
            if cell["valid"] < (cell["attempts"] if ordinary else max(3, cell["attempts"] / 3)):
                issues.append(f"{name} {arm}: only {cell['valid']} of {cell['attempts']} attempts were valid")
            if cell["unclean"]:
                issues.append(f"{name} {arm}: {cell['unclean']} attempts began before the avatar was at rest at its start")
            if arm == tested and cell["stoppedExcluded"]:
                issues.append(f"{name} {arm}: the avatar also stopped in {cell['stoppedExcluded']} excluded attempts")
            if ordinary and cell["kept"] < cell["valid"]:
                issues.append(f"{name} {arm}: the avatar did not keep its speed in an ordinary hold")
            if ordinary and cell["valid"] and cell["stopAfterMs"] is None:
                issues.append(f"{name} {arm}: the avatar did not stop after an ordinary release")
        if name.startswith("notch") and len(cells) == 2 and not cells["base"]["stopped"]:
            issues.append(f"{name}: the base build never stopped, so there is nothing to compare")
        if ordinary and len(cells) == 2 and all(cell["kept"] and cell["stopAfterMs"] is not None for cell in cells.values()):
            before, after = cells["base"], cells["fixed"]
            frame = 1000 / int(re.search(r"(\d+)fps", name)[1])
            if (abs(after["stopAfterMs"] - before["stopAfterMs"]) > max(50, 1.5 * frame)
                    or abs(after["endRequestedMps"] / before["endRequestedMps"] - 1) > 0.05):
                issues.append(f"{name}: an ordinary hold or release behaves differently in the two builds")
    print(f"\n{'case':24}{'build':8}{'valid':>9}{'stopped':>9}{'dipped':>8}{'moved':>8}{'stood ms':>10}  excluded")
    for name, cells in table.items():
        for arm, cell in cells.items():
            share = "-" if cell["movedShare"] is None else f"{cell['movedShare']:.0%}"
            print(f"{name:24}{arm:8}{cell['valid']:>4}/{cell['attempts']:<4}{cell['stopped']:>9}{cell['dipped']:>8}{share:>8}"
                  f"{'-' if cell['standingMs'] is None else format(cell['standingMs'], '.0f'):>10}  "
                  f"{cell['excluded'] or ''} {cell['orders'] or ''} "
                  f"{'stops in %.0f ms' % cell['stopAfterMs'] if cell.get('stopAfterMs') is not None else ''}")
    for run, by_fps in frames.items():
        print(f"{run} frame intervals (ms):", {fps: {key: round(value, 1) for key, value in row.items()}
                                              for fps, row in by_fps.items()})
    for arm, total in totals.items():
        focus = [cells[arm] for name, cells in table.items() if name.startswith("focus") and arm in cells]
        print(f"{arm}: with the key held the avatar stopped in {total['stopped']} of {total['valid']} valid release-press attempts"
              f" and in {sum(cell['stopped'] for cell in focus)} of {sum(cell['valid'] for cell in focus)} focus changes")
    for issue in issues:
        print("Issue:", issue)
    if any(cells[tested]["stopped"] for cells in table.values()):
        status = "fail"
    elif issues:
        status = "inconclusive"
    else:
        status = "pass"
    web["comparison"] = {"status": status, "stoppedWhileHeld": totals, "table": table, "frameIntervalMs": frames,
                         "issues": issues}
    print("Result:", status)
    return EXIT[status]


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
    return EXIT[status]
