"""The live files check compares what a server sends for each engine file with the build record."""
import contextlib
import gzip
import hashlib
import http.server
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
import zlib

SPEC = importlib.util.spec_from_file_location('bevy_live_files', Path(__file__).parents[1] / 'bevy-live-files.py')
live = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(live)

JS, WASM = 'engine/pkg/webgpu_build.js', 'engine/pkg/webgpu_build_bg.wasm'


class Site:
    """A /play host serving each file plain, or gzipped to a client that accepts gzip."""

    def __init__(self, files, record=None):
        self.files = dict(files)
        self.compressed = {}
        self.encoding = 'gzip'
        record = record or {'build_revision': 'abc', 'files': {path: hashlib.sha256(body).hexdigest() for path, body in files.items()}}
        self.files['sites-play.json'] = json.dumps(record).encode()
        site = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                path = self.path.removeprefix('/play/')
                if path not in site.files:
                    self.send_error(404)
                    return
                body, encoding = site.files[path], None
                if 'gzip' in self.headers.get('Accept-Encoding', ''):
                    body, encoding = site.compressed.get(path, gzip.compress(body)), site.encoding
                self.send_response(200)
                if encoding:
                    self.send_header('Content-Encoding', encoding)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class LiveFilesTest(unittest.TestCase):
    def serve(self, files=None, record=None):
        site = Site(files or {JS: b'export function start() {}\n', WASM: b'\0asm-new', 'service_worker.js': b'self.x = 1\n'}, record)
        self.addCleanup(site.close)
        return site

    def run_check(self, site):
        report = Path(self.enterContext(tempfile.TemporaryDirectory()))
        with contextlib.redirect_stdout(io.StringIO()):
            code = live.main(['--base-url', site.url, '--report', str(report)])
        return code, json.loads((report / 'results.json').read_text()), (report / 'summary.md').read_text()

    def test_matching_files_pass_for_both_requests(self):
        code, result, summary = self.run_check(self.serve())
        self.assertEqual((code, result['checked'], result['differ'], result['unchecked']), (0, 4, [], []))
        self.assertIn('All 4 responses match', summary)

    def test_only_engine_files_are_checked(self):
        site = self.serve()
        site.files['service_worker.js'] = b'changed'
        code, result, _ = self.run_check(site)
        self.assertEqual((code, result['checked']), (0, 4))

    def test_a_served_file_that_differs_from_its_recorded_hash_fails(self):
        site = self.serve()
        site.files[JS] = b'export function start() { old() }\n'
        code, result, summary = self.run_check(site)
        self.assertEqual(code, 1)
        self.assertEqual([(d['path'], d['request']) for d in result['differ']], [(JS, 'browser'), (JS, 'uncompressed')])
        self.assertIn(f'`{JS}`', summary)

    def test_a_stale_compressed_copy_fails_only_the_browser_request(self):
        site = self.serve()
        site.compressed[JS] = gzip.compress(b'export function start() { old() }\n')
        code, result, _ = self.run_check(site)
        self.assertEqual(code, 1)
        self.assertEqual([(d['path'], d['request'], d['content-encoding']) for d in result['differ']], [(JS, 'browser', 'gzip')])

    def test_a_missing_file_is_reported_unchecked(self):
        site = self.serve()
        del site.files[WASM]
        code, result, summary = self.run_check(site)
        self.assertEqual(code, 1)
        self.assertEqual({(u['path'], u['reason']) for u in result['unchecked']}, {(WASM, 'HTTP 404')})
        self.assertIn('could not be checked', summary)

    def test_an_encoding_it_cannot_decode_fails_closed(self):
        site = self.serve()
        site.encoding = 'compress'
        code, result, _ = self.run_check(site)
        self.assertEqual(code, 1)
        self.assertEqual({u['request'] for u in result['unchecked']}, {'browser'})
        self.assertEqual(result['differ'], [])

    def test_a_record_without_engine_files_fails(self):
        site = self.serve(record={'files': {'service_worker.js': '00'}})
        code, result, summary = self.run_check(site)
        self.assertEqual(code, 1)
        self.assertEqual(result['error'], 'the build record lists no engine files')
        self.assertIn('could not read the build record', summary)

    def test_the_edge_analytics_beacon_is_not_a_difference_but_other_html_edits_are(self):
        page = 'engine/headless.html'
        site = self.serve({page: b'<!doctype html>\n<title>x</title>\n'})
        site.files[page] += b'<script defer src="https://static.cloudflareinsights.com/beacon.min.js/v1" data-cf-beacon="{}"></script>\n'
        self.assertEqual(self.run_check(site)[0], 0)
        site.files[page] += b'<script src="https://example.invalid/x.js"></script>\n'
        self.assertEqual(self.run_check(site)[0], 1)

    def test_deflate_accepts_zlib_and_raw_streams(self):
        body = b'engine bytes'
        raw = zlib.compressobj(wbits=-zlib.MAX_WBITS)
        self.assertEqual(live.decode(zlib.compress(body), 'deflate'), body)
        self.assertEqual(live.decode(raw.compress(body) + raw.flush(), 'deflate'), body)


if __name__ == '__main__':
    unittest.main()
