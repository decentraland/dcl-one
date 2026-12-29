"""Exercise direct invocations against a loopback object store, with no AWS credentials."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

ENTITY = "bafkreiffhhij6erqgdnxvjr2z5h66f2jzfdm4q6cmhoo44qgilnh3yrnhq"
KEYS = sorted(f"/fixture/revision/manifest/{ENTITY}_{platform}.json" for platform in ("windows", "mac"))


class Store(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.reads.append(self.path)
        if self.path not in KEYS:
            self.send_error(404)
            return
        body = b'{"exitCode":0,"version":"v49","recipes":{},"files":[]}'
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def check(args, store, host, path="content", allowed="content.example.org"):
    env = {
        "PATH": os.environ["PATH"],
        "ABGEN_BEVY_VARIANTS": "0",
        "ENABLE_LODS": "0",
        "RUST_LOG": "off",
        "ABGEN_S3_ENDPOINT": f"http://127.0.0.1:{store.server_port}",
        "ABGEN_S3_BUCKET": "fixture/revision",
        "ABGEN_S3_PATH_STYLE": "1",
        "ABGEN_S3_ACCESS_KEY": "fixture",
        "ABGEN_S3_SECRET_KEY": "fixture",
        "ALLOWED_CONTENT_SERVER_HOSTS": allowed,
    }
    if args.image:
        cmd = ["docker", "run", "--rm", "--network", "host", "--read-only",
               "--tmpfs", "/tmp:rw,mode=1777", "--cap-drop", "ALL"]
        for key in env.keys() - {"PATH"}:
            cmd.extend(["--env", key])
    else:
        env["ABGEN_ROOT"] = str(Path(__file__).resolve().parent)
        cmd = [args.binary]
    event = {"entityId": ENTITY, "contentServerUrl": f"https://{host}/{path}"}
    store.reads.clear()
    with tempfile.TemporaryDirectory() as tmp:
        payload = Path(tmp) / "event.json"
        payload.write_text(json.dumps(event))
        payload.chmod(0o644)
        if args.image:
            cmd.extend(["--volume", f"{payload}:/event.json:ro", args.image, "--once", "/event.json"])
        else:
            cmd.extend(["--once", str(payload)])
        result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=60)
    if not allowed or host != allowed:
        if result.returncode == 0 or "ALLOWED_CONTENT_SERVER_HOSTS" not in result.stderr or store.reads:
            raise RuntimeError(f"expected refusal before storage access: {result}")
        return
    if result.returncode or sorted(store.reads) != KEYS:
        raise RuntimeError(f"unexpected manifest reads {store.reads}: {result}")
    job, = json.loads(result.stdout)["jobs"]
    if job["entityId"] != ENTITY or job["skipped"] != "already-converted":
        raise RuntimeError(job)


def main():
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--binary")
    source.add_argument("--image")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), Store) as store:
        store.reads = []
        threading.Thread(target=store.serve_forever, daemon=True).start()
        try:
            check(args, store, "content.example.org", allowed="")
            check(args, store, "other.example.org")
            for path in ("content", "worlds-content-server"):
                for _ in range(2):
                    check(args, store, "content.example.org", path)
        finally:
            store.shutdown()
    print("Content host refusals and repeat direct invocations passed")


if __name__ == "__main__":
    main()
