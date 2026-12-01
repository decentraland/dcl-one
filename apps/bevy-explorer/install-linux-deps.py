#!/usr/bin/env python3
"""Install CI packages from Ubuntu's archive without the slow Azure mirror."""
import argparse
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time

FALLBACK_MIRROR = 'https://mirrors.edge.kernel.org/ubuntu/'


def resolves(host):
    try:
        socket.getaddrinfo(host, 443)
    except OSError:
        return False
    return True


def prefer_fallback(mirrors):
    if not mirrors.is_file():
        return False
    listed = mirrors.read_text()
    preferred = f'{FALLBACK_MIRROR}\tpriority:0\n'
    if listed.startswith(preferred):
        return False
    retained = [line for line in listed.splitlines(keepends=True)
                if line.split()[:1] != [FALLBACK_MIRROR]]
    mirrors.write_text(preferred + ''.join(retained))
    return True


def configure(apt_root):
    # Hosted runners point both source formats at mirror+file:.../apt-mirrors.txt.
    # Replace the Azure entry there as well as direct URLs in older images.
    # Keep suites, components, signing keys, security and third-party sources.
    sources = [apt_root / 'apt-mirrors.txt', apt_root / 'sources.list',
               *sorted((apt_root / 'sources.list.d').glob('*.list')),
               *sorted((apt_root / 'sources.list.d').glob('*.sources'))]
    for path in sources:
        if not path.is_file():
            continue
        original = path.read_text()
        updated = re.sub(r'https?://azure\.archive\.ubuntu\.com/ubuntu(?=[/\s]|$)',
                         'https://archive.ubuntu.com/ubuntu', original)
        if updated != original:
            path.write_text(updated)
            print(f'Using the Ubuntu archive in {path.name}', flush=True)
    mirrors = apt_root / 'apt-mirrors.txt'
    if mirrors.is_file() and not resolves('archive.ubuntu.com') and prefer_fallback(mirrors):
        print('archive.ubuntu.com does not resolve; trying mirrors.edge.kernel.org first', flush=True)
    config = apt_root / 'apt.conf.d/80-bevy-ci-network'
    config.write_text('Acquire::Retries "3";\n'
                      'Acquire::http::Timeout "30";\n'
                      'Acquire::https::Timeout "30";\n')


def ubuntu_transfer_failed(detail, mirrors):
    failures = [line.removeprefix('E: Failed to fetch ').split(maxsplit=1)
                for line in detail.splitlines() if line.startswith('E: Failed to fetch ')]
    network_errors = ('connect', 'timed out', 'timeout', 'resolving', 'resolve',
                      'server fd', 'network is unreachable', 'tls handshake')
    return bool(failures) and all(
        len(parts) == 2
        and (parts[0].startswith(f'mirror+file:{mirrors}/')
             or re.match(r'https?://(?:archive|security)\.ubuntu\.com/ubuntu/', parts[0]))
        and any(reason in parts[1].lower() for reason in network_errors)
        for parts in failures)


def install(packages, apt_root=Path('/etc/apt')):
    configure(apt_root)
    # The runner is disposable: needrestart's scan and service restarts after the install only use time.
    env = {**os.environ, 'LC_ALL': 'C', 'DEBIAN_FRONTEND': 'noninteractive', 'NEEDRESTART_SUSPEND': '1'}
    started = time.monotonic()
    update = ['apt-get', '-o', 'APT::Update::Error-Mode=any', 'update']
    get_packages = ['apt-get', 'install', '--yes', '--no-install-recommends', *packages]
    try:
        for command in (update, get_packages):
            result = subprocess.run(command, env=env, check=True, stderr=subprocess.PIPE, text=True)
            if result.stderr:
                print(result.stderr, end='', file=sys.stderr)
    except subprocess.CalledProcessError as error:
        detail = error.stderr or ''
        print(detail, end='', file=sys.stderr)
        mirrors = apt_root / 'apt-mirrors.txt'
        if not ubuntu_transfer_failed(detail, mirrors) or not prefer_fallback(mirrors):
            raise
        print('Ubuntu mirror transfer failed; retrying the signed index update via '
              'mirrors.edge.kernel.org', flush=True)
        subprocess.run(update, env=env, check=True)
        subprocess.run(get_packages, env=env, check=True)
    print(f'Linux dependency installation: {time.monotonic() - started:.1f}s', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('packages', nargs='+')
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Run with sudo on the disposable Ubuntu CI runner')
    install(args.packages)


if __name__ == '__main__':
    main()
