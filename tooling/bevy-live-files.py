#!/usr/bin/env python3
"""Check that the live /play site serves the engine files of the build its sites-play.json records."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.request
import zlib

DEFAULT_BASE_URL = 'https://dcl.dev'
RECORD = 'play/sites-play.json'
PREFIX = 'engine/'
# A cache keeps one copy per encoding: ask as Chrome does, and once with no compression.
REQUESTS = {'browser': 'gzip, deflate, br, zstd', 'uncompressed': 'identity'}
TIMEOUT = 120
ATTEMPTS = 2
USER_AGENT = 'dcl-one-live-files-check'
# Cloudflare Web Analytics adds its beacon to HTML pages at the edge; the rest must match.
BEACON = re.compile(rb'<script [^>]*src="https://static\.cloudflareinsights\.com/beacon\.min\.js[^"]*"[^>]*></script>\n?')


class Unreadable(Exception):
    pass


def decode(body, encoding):
    encoding = (encoding or 'identity').strip().lower()
    try:
        if encoding == 'identity':
            return body
        if encoding in ('gzip', 'x-gzip'):
            return zlib.decompress(body, 16 + zlib.MAX_WBITS)
        if encoding == 'deflate':
            try:
                return zlib.decompress(body)
            except zlib.error:
                return zlib.decompress(body, -zlib.MAX_WBITS)
        if encoding == 'br':
            import brotli
            return brotli.decompress(body)
        if encoding == 'zstd':
            from compression import zstd
            return zstd.decompress(body)
    except ImportError as error:
        raise Unreadable(f'no {encoding} decoder here ({error.name})') from error
    except Exception as error:
        raise Unreadable(f'{encoding} body does not decode: {error}') from error
    raise Unreadable(f'unknown content-encoding {encoding!r}')


def fetch(url, accept_encoding):
    request = urllib.request.Request(url, headers={'Accept-Encoding': accept_encoding, 'User-Agent': USER_AGENT})
    for attempt in range(ATTEMPTS):
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                body = response.read()
                headers = {name: response.headers.get(name) for name in ('content-encoding', 'etag', 'cf-cache-status', 'age')}
                return body, headers
        except urllib.error.HTTPError as error:
            error.close()
            if error.code < 500 or attempt + 1 == ATTEMPTS:
                raise Unreadable(f'HTTP {error.code}') from error
        except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
            if attempt + 1 == ATTEMPTS:
                raise Unreadable(f'request failed: {getattr(error, "reason", error)}') from error
        time.sleep(2)


def engine_files(record):
    files = record.get('files') if isinstance(record, dict) else None
    if not isinstance(files, dict):
        raise Unreadable('the build record has no files map')
    return {path: digest for path, digest in sorted(files.items()) if path.startswith(PREFIX)}


def check(base_url, fetch=fetch):
    base = base_url.rstrip('/') + '/'
    body, _ = fetch(base + RECORD, REQUESTS['uncompressed'])
    try:
        record = json.loads(body)
    except ValueError as error:
        raise Unreadable(f'{RECORD} is not JSON: {error}') from error
    files = engine_files(record)
    if not files:
        raise Unreadable('the build record lists no engine files')
    result = {'base_url': base_url, 'build_revision': record.get('build_revision'), 'checked': 0, 'differ': [], 'unchecked': []}
    for path, expected in files.items():
        for name, accept in REQUESTS.items():
            entry = {'path': path, 'request': name}
            try:
                raw, headers = fetch(base + 'play/' + path, accept)
                body = decode(raw, headers.get('content-encoding'))
                if path.endswith('.html'):
                    body = BEACON.sub(b'', body)
                served = hashlib.sha256(body).hexdigest()
            except Unreadable as error:
                result['unchecked'].append({**entry, 'reason': str(error)})
                continue
            result['checked'] += 1
            if served != expected:
                result['differ'].append({**entry, 'expected': expected, 'served': served,
                                         **{key: value for key, value in headers.items() if value}})
    return result


def summary(result):
    lines = [f"Live files check of {result['base_url']}/play, build `{result.get('build_revision')}`.", '']
    if result.get('error'):
        lines.append(f"The check could not read the build record: {result['error']}")
        return '\n'.join(lines) + '\n'
    if result['differ']:
        lines += ['Served files that differ from the build record:', '',
                  '| File | Request | Encoding | ETag | Cache | Served sha256 |', '| --- | --- | --- | --- | --- | --- |']
        lines += [f"| `{d['path']}` | {d['request']} | {d.get('content-encoding', 'identity')} | `{d.get('etag', '')}` "
                  f"| {d.get('cf-cache-status', '')} | `{d['served'][:16]}` |" for d in result['differ']]
        lines.append('')
    if result['unchecked']:
        lines += ['Files that could not be checked:', '']
        lines += [f"- `{u['path']}` ({u['request']}): {u['reason']}" for u in result['unchecked']]
        lines.append('')
    if not result['differ'] and not result['unchecked']:
        lines.append(f"All {result['checked']} responses match the build record.")
    return '\n'.join(lines) + '\n'


def main(argv=None, fetch=fetch):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', default=DEFAULT_BASE_URL)
    parser.add_argument('--report', type=Path, help='directory for results.json and summary.md')
    args = parser.parse_args(argv)
    try:
        result = check(args.base_url, fetch=fetch)
    except Unreadable as error:
        result = {'base_url': args.base_url, 'build_revision': None, 'checked': 0, 'differ': [], 'unchecked': [], 'error': str(error)}
    text = summary(result)
    if args.report:
        args.report.mkdir(parents=True, exist_ok=True)
        (args.report / 'results.json').write_text(json.dumps(result, indent=2) + '\n')
        (args.report / 'summary.md').write_text(text)
    print(text, end='')
    return 1 if result.get('error') or result['differ'] or result['unchecked'] else 0


if __name__ == '__main__':
    sys.exit(main())
