"""The base chunk staging tool, against local servers that stand for the community's repository and a node."""
import contextlib
import importlib.util
import io
import json
import re
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import Image

TOOL = Path(__file__).resolve().parents[1] / "satellite-base-chunks.py"
spec = importlib.util.spec_from_file_location("satellite_base_chunks", TOOL)
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)


def jpeg(col, row, size=tool.CHUNK_PIXELS, quality=90):
    out = io.BytesIO()
    Image.new("RGB", (size, size), (col * 30, row * 30, 80)).save(out, "JPEG", quality=quality)
    return out.getvalue()


@contextlib.contextmanager
def serve(routes):
    """`routes` maps a request path (`%2C` kept as sent) to its body; any other path is a 404."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = routes.get(self.path)
            self.send_response(200 if body is not None else 404)
            self.end_headers()
            if body is not None:
                self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def community():
    return {f"/{col}%2C{row}.jpg": jpeg(col, row) for col, row in tool.cells()}


class StageTest(unittest.TestCase):
    def stage(self, routes, out):
        with serve(routes) as origin:
            return tool.stage(origin + "/{col}%2C{row}.jpg", out)

    def test_writes_every_chunk_under_a_version_named_by_its_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            version, folder, size = self.stage(community(), Path(tmp))
            self.assertRegex(version, r"^v1-[0-9a-f]{12}$")
            self.assertEqual(folder, Path(tmp) / "base" / version)
            names = sorted(p.name for p in folder.iterdir())
            self.assertEqual(len(names), 65)
            self.assertIn("3,4.jpg", names)
            self.assertIn("SHA256SUMS", names)
            self.assertEqual(size, sum(len(body) for body in community().values()))
            self.assertEqual((folder / "3,4.jpg").read_bytes(), jpeg(3, 4))
            self.assertEqual(len(tool.read_sums(folder)), 64)

    def test_the_same_chunks_are_the_same_version_and_a_changed_one_is_another(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b, tempfile.TemporaryDirectory() as c:
            first = self.stage(community(), Path(a))[0]
            self.assertEqual(self.stage(community(), Path(b))[0], first)
            changed = community()
            changed["/0%2C0.jpg"] = jpeg(0, 0, quality=50)
            self.assertNotEqual(self.stage(changed, Path(c))[0], first)

    def test_refuses_a_missing_chunk_and_a_chunk_that_is_no_512_px_jpeg(self):
        for name, routes in {
            "missing": {k: v for k, v in community().items() if k != "/7%2C7.jpg"},
            "not a jpeg": {**community(), "/2%2C2.jpg": b"<html>rate limited</html>"},
            "wrong size": {**community(), "/2%2C2.jpg": jpeg(2, 2, size=256)},
        }.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                with self.assertRaises(Exception):
                    self.stage(routes, Path(tmp))
                self.assertFalse((Path(tmp) / "base").exists(), "nothing is written for a set that is not whole")


class VerifyTest(unittest.TestCase):
    def node(self, staged_folder, version, damaged=None):
        routes = {"/manifest.json": json.dumps({"sections": {"3,3": "v"}, "base": version}).encode()}
        for col, row in tool.cells():
            body = (staged_folder / f"{col},{row}.jpg").read_bytes()
            routes[f"/base/{version}/{col}%2C{row}.jpg"] = jpeg(col, row, quality=40) if (col, row) == damaged else body
        return routes

    def test_a_node_that_serves_the_staged_set_passes_and_a_changed_chunk_is_named(self):
        with tempfile.TemporaryDirectory() as tmp, serve(community()) as origin:
            version, folder, _ = tool.stage(origin + "/{col}%2C{row}.jpg", Path(tmp))
            with serve(self.node(folder, version)) as node:
                self.assertEqual(tool.verify(node, folder), [])
            with serve(self.node(folder, version, damaged=(5, 1))) as node:
                self.assertEqual(tool.verify(node, folder), ["5,1.jpg: differs from the staged chunk"])

    def test_a_node_whose_manifest_names_another_set_or_none_fails(self):
        with tempfile.TemporaryDirectory() as tmp, serve(community()) as origin:
            version, folder, _ = tool.stage(origin + "/{col}%2C{row}.jpg", Path(tmp))
            routes = self.node(folder, "v1-other")
            with serve(routes) as node:
                self.assertTrue(tool.verify(node, folder)[0].startswith("the manifest names base 'v1-other'"))
            with serve({"/manifest.json": b'{"sections": {"3,3": "v"}}'}) as node:
                problems = tool.verify(node, folder)
                self.assertIn("the manifest names no base set", problems[-1])


class MainTest(unittest.TestCase):
    def test_a_node_or_source_that_does_not_answer_is_an_error_line_not_a_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            for argv in (
                ["verify", "--url", "http://127.0.0.1:9", "--staged", tmp],
                ["stage", "--out", tmp, "--source", "http://127.0.0.1:9/{col}/{row}"],
            ):
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    self.assertEqual(tool.main(argv), 2)
                self.assertTrue(err.getvalue().startswith("error: "), err.getvalue())


class PinnedCommitTest(unittest.TestCase):
    """The community's commit and URL are written where the node, the dev stack, this tool and the clients' fallback each
    need them; one bump has to reach all four."""

    ROOT = Path(__file__).resolve().parents[2]

    def read(self, relative):
        return (self.ROOT / relative).read_text(encoding="utf-8")

    def test_every_copy_names_the_same_commit_and_url(self):
        posture = self.read("services/catalyst/config/src/posture.rs")
        commit = re.search(r'SATELLITE_BASE_CHUNKS_COMMIT: &str = "([0-9a-f]{40})"', posture).group(1)
        url = re.search(r'SATELLITE_BASE_CHUNKS_URL: &str = "([^"]+)"', posture).group(1)
        self.assertEqual(tool.DEFAULT_REF, commit)
        self.assertEqual(tool.DEFAULT_SOURCE.replace("{ref}", "{version}"), url)
        dev = self.read("tooling/dev.py")
        self.assertIn(f"'SATELLITE_MAPS_BASE_SOURCE_VERSION': '{commit}'", dev)
        self.assertIn(f"'SATELLITE_MAPS_BASE_SOURCE_URL': '{url}'", dev)
        client = self.read("library/explorer-core/features/map/satellitePyramid.ts")
        self.assertIn(url.replace("{version}", commit).rsplit("{col}", 1)[0], client)


if __name__ == "__main__":
    unittest.main()
