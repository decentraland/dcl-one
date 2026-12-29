"""Run a real conversion against a loopback content origin and persistent local results."""

import argparse
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

TOKEN = secrets.token_hex(24)
CONTENT = {}
STARTED = threading.Event()
RESUME = threading.Event()


def add(data):
    cid = b"\x01\x55\x12\x20" + hashlib.sha256(data).digest()
    key = "b" + base64.b32encode(cid).decode().lower().rstrip("=")
    CONTENT[key] = data
    return key


class Origin(BaseHTTPRequestHandler):
    def do_GET(self):
        data = CONTENT.get(self.path.rsplit("/", 1)[-1])
        if data is None:
            self.send_error(404)
            return
        STARTED.set()
        if not RESUME.wait(30):
            self.send_error(503)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The first worker was deliberately stopped during the request.


def request(path, expected=200, event=None, token=TOKEN):
    req = Request(ENDPOINT + path)
    if event is not None:
        req.add_header("Authorization", f"Bearer {token}")
        req.add_header("Content-Type", "application/json")
        req.data = json.dumps(event).encode()
    try:
        response = urlopen(req, timeout=5)
    except HTTPError as error:
        response = error
    with response:
        if response.status != expected:
            raise RuntimeError((path, response.status, expected))
        return response.read()


def wait_for(path):
    for _ in range(300):
        try:
            return request(path)
        except (OSError, RuntimeError):
            time.sleep(.1)
    raise RuntimeError(f"timeout waiting for {path}")


def wait_for_drain(directory):
    for _ in range(300):
        if json.loads((Path(directory) / "queue.json").read_bytes()) == []:
            return
        time.sleep(.1)
    raise RuntimeError("worker did not drain the queue")


class Native:
    def __init__(self, binary, env):
        self.process = subprocess.Popen([binary, "--worker"], env=env)

    def stop(self):
        self.process.kill()
        self.process.wait(timeout=10)


class Container:
    """Run the image on a Linux runner with access to the loopback fixture."""

    def __init__(self, image, env):
        self.id = subprocess.check_output([
            "docker", "run", "--detach", "--network", "host", "--read-only", "--cap-drop", "ALL",
            "--tmpfs", "/tmp:rw,mode=1777", "--user", f"{os.getuid()}:{os.getgid()}",
            "--volume", f"{env['ABGEN_WORKER_DIR']}:/data", "-e", "ABGEN_WORKER_DIR=/data",
            "-e", "ABGEN_WORKER_BIND", "-e", "ABGEN_WORKER_TOKEN", "-e", "ABGEN_WORKER_ORIGIN",
            "-e", "ABGEN_GPU_BACKEND", "-e", "RAYON_NUM_THREADS", image, "--worker",
        ], text=True, env=env).strip()

    def stop(self):
        if self.id:
            subprocess.run(["docker", "rm", "--force", self.id], check=True, timeout=30)
            self.id = None


def exercise(start, origin, directory):
    glb = Path(__file__).parent / "crate/abgen-wasm/test/fixtures/normal-quad.glb"
    model = add(glb.read_bytes())

    def event(kind, path, label=""):
        entity = {"type": kind, "content": [{"file": "model.glb", "hash": model}],
                  "metadata": {"scene": {"base": "0,0", "parcels": ["0,0"]}, "name": path + label}}
        cid = add(json.dumps(entity).encode())
        return {"entityId": cid, "contentServerUrl": origin + path}

    scene = event("scene", "/content")
    world = event("scene", "/worlds-content-server")
    wearable = event("wearable", "/content")
    emote = event("emote", "/content")
    key = f"/results/manifest/{scene['entityId']}_windows.json"
    worker = start()
    try:
        wait_for("/ping")
        request(key, 404)
        request("/jobs", 401, scene, "incorrect")
        request("/jobs", 400, dict(scene, force=True))
        request("/jobs", 400, dict(scene, entityId="../queue.json"))
        request("/jobs", 400, dict(scene, contentServerUrl=origin + "/other"))
        if STARTED.is_set():
            raise RuntimeError("a read or rejected submission started conversion")
        request("/jobs", 202, scene)
        if not STARTED.wait(10):
            raise RuntimeError("conversion never reached the origin")
        request("/jobs", 202, scene)
        request("/jobs", 202, world)
        request("/jobs", 429, wearable)
        worker.stop()
        RESUME.set()
        worker = start()
        wait_for("/ping")
        for job in [scene, world, wearable, emote]:
            if job in [wearable, emote]:
                request("/jobs", 202, job)
            cid = job["entityId"]
            for platform in ["windows", "mac"]:
                manifest = json.loads(wait_for(f"/results/manifest/{cid}_{platform}.json"))
                # Catalyst skips the listed dcl directory. Every other entry is an object.
                files = [f for f in manifest["files"] if f != "dcl"]
                if manifest["exitCode"] != 0 or not files:
                    raise RuntimeError(manifest)
                placement = "assets" if job in [scene, world] else cid
                for name in files:
                    if not request(f"/results/{manifest['version']}/{placement}/{name}"):
                        raise RuntimeError(f"empty asset {name}")
            bevy = json.loads(wait_for(f"/results/bevy/manifest/{cid}.json"))
            if not bevy["files"].get(model):
                raise RuntimeError("no GLB variants")
            for variant in bevy["files"][model]:
                if not request("/results/" + variant):
                    raise RuntimeError(f"empty variant {variant}")
        wait_for_drain(directory)
        original = request(key)
        with urlopen(Request(ENDPOINT + key, method="HEAD"), timeout=5) as response:
            if int(response.headers["Content-Length"]) != len(original) or response.read():
                raise RuntimeError("HEAD did not describe the published object")
        request("/jobs", 202, scene)
        wait_for_drain(directory)
        if request(key) != original:
            raise RuntimeError("repeat changed a published manifest")
        request("/results/%2e%2e/queue.json", 404)
        # A failed write must leave the manifest absent. Redelivery can repair it.
        blocked = event("scene", "/content", "disk")
        name = blocked["entityId"] + "_windows.json"
        obstacle = Path(directory) / "objects" / "manifest" / name
        obstacle.mkdir()
        request("/jobs", 202, blocked)
        wait_for_drain(directory)
        request("/results/manifest/" + name, 404)
        obstacle.rmdir()
        request("/jobs", 202, blocked)
        wait_for_drain(directory)
        request("/results/manifest/" + name)
        if args.catalyst_test:
            extra = [event(kind, path, "catalyst")["entityId"] for kind, path in [
                ("scene", "/content"), ("scene", "/worlds-content-server"),
                ("wearable", "/content"), ("emote", "/content"),
            ]]
            test_env = dict(PATH=os.environ["PATH"], CATALYST_TEST_DATABASE_URL=os.environ["CATALYST_TEST_DATABASE_URL"],
                            ABGEN_TEST_WORKER=ENDPOINT, ABGEN_TEST_ENTITIES=json.dumps(extra),
                            ABGEN_TEST_ORIGIN=origin, ABGEN_TEST_TOKEN=TOKEN)
            subprocess.run([args.catalyst_test, "--exact", "abgen::tests::self_hosted_publication_waits_for_both_manifests",
                            "--test-threads=1"], env=test_env, check=True, timeout=120)
            for cid in extra:
                wait_for(f"/results/bevy/manifest/{cid}.json")
        print("Verified authenticated dispatch, overload, restart and asset reads without AWS")
    finally:
        RESUME.set()
        worker.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--binary")
    source.add_argument("--image")
    parser.add_argument("--catalyst-test", help="Catalyst libtest binary with a scratch database")
    args = parser.parse_args()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        bind = f"127.0.0.1:{sock.getsockname()[1]}"
    ENDPOINT = "http://" + bind
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Origin) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        env = dict(PATH=os.environ["PATH"], ABGEN_WORKER_ORIGIN=origin, ABGEN_WORKER_BIND=bind,
                   ABGEN_WORKER_DIR=tmp, ABGEN_WORKER_TOKEN=TOKEN, ABGEN_GPU_BACKEND="off",
                   ABGEN_ROOT=str(Path(__file__).resolve().parent), RAYON_NUM_THREADS="2")
        def start():
            if args.image:
                return Container(args.image, env)
            if RESUME.is_set():
                token_file = Path(tmp) / "test-token"
                token_file.write_text(TOKEN + "\n")
                del env["ABGEN_WORKER_TOKEN"]
                env["ABGEN_WORKER_TOKEN_FILE"] = str(token_file)
            return Native(args.binary, env)

        exercise(start, origin, tmp)
