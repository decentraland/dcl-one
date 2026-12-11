#!/usr/bin/env python3
"""Install and build the SDK in library/js-sdk-toolchain, unless the one on disk is built from these sources.

The bridge and movement scenes link that SDK and are bundled and exported with its commands, and the
scene runtime's rewrite library is built from it. Its `make install` generates the protocol
(library/protocol) and builds library/hashing; its `make build` writes each package's files.
build-web.py, build-scene-runtime.py and the justfile take the answer of this script.

  scene-sdk.py              install and build, unless the SDK on disk is built from these sources; exits 1
                            when an input changed while it built, naming it
  scene-sdk.py check        say whether it is, and what differs; exits 1 when it is not
  scene-sdk.py check --newer-than FILE
                            exits 1 too when it was built after FILE was written, or FILE is missing
  scene-sdk.py key          the key of an archive of what the install and build write for these sources
  scene-sdk.py pack FILE    archive what the install and build wrote: the node_modules folders and the built files
  scene-sdk.py unpack FILE  place that archive in a checkout; a file that is on disk stays as it is

"Built from these sources" holds when a finished install and build left a record (RECORD), the
inputs on disk are the ones of the record, each node_modules the install filled is the one it left,
and every file that build wrote outside node_modules is on disk with the bytes it had then. The
inputs are each file of INPUTS that is not markdown (a tracked file by its blob; one edited, deleted
or added and not ignored by its bytes), the protoc the Makefile is told to take and the platform. A
build made by hand, or one that failed, leaves no record that matches, so the next run builds again.
Environment: PNPM and SDK_PROTOC, as the SDK's Makefile reads them; SDK_PROTOC is a name on PATH or an
absolute path.
"""
import argparse
import contextlib
import fnmatch
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import platform
import shutil
import subprocess
import sys
import tarfile
import time

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location('play_artifact', ROOT / 'tooling/play-artifact.py')
artifact = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(artifact)

WINDOWS = os.name == 'nt'
SDK = artifact.SDK.rstrip('/')
# What the install and build read for the scenes and the scene runtime.
INPUTS = artifact.SCENE_SDK
# Where they write: the SDK, the protocol it installs and generates from, and library/hashing.
TREES = (SDK, 'library/protocol', 'library/hashing')
# In node_modules: no input (git ignores it), gone with the install, and inside what `pack` archives.
RECORD = SDK + '/node_modules/.scene-sdk.json'
# What a record holds and how it is compared: a record of another format is no record, so a change to either
# changes this number.
FORMAT = 1
# In the checkout's git directory: a file in the SDK's tree that git does not ignore is an input.
LOCK = 'scene-sdk.lock'
# Written and removed at the start of a build, for its time (see started).
START = SDK + '/node_modules/.scene-sdk.start'
# The names an editor gives the files it keeps beside one it has open: vim's swap files and backups, emacs'
# locks and autosaves.
EDITOR_FILES = ('.*.sw?', '*~', '.#*', '#*#')


def git_bash():
    # `bash` on a Windows PATH is often WSL's launcher (System32). Git for Windows' own bash sits at
    # <root>/bin/bash.exe, which puts Git's tools on PATH; `git --exec-path` is under <root>.
    exec_path = subprocess.run(('git', '--exec-path'), capture_output=True, text=True, check=True).stdout
    for parent in Path(exec_path.strip()).parents:
        if (parent / 'bin/bash.exe').is_file():
            return str(parent / 'bin/bash.exe')
    raise SystemExit('Git Bash not found: install Git for Windows (scripts/gen-ts-bindings.sh needs bash)')


def program(name, env=None):
    """What starts `name`. Windows starts a .cmd or .exe (corepack.cmd, pnpm.cmd) only by its full path, found
    on the PATH the command runs with, and its bash is Git for Windows' own."""
    if not WINDOWS:
        return name
    if name == 'bash':
        return git_bash()
    return shutil.which(name, path=(os.environ if env is None else env).get('PATH')) or name


def run(*args, cwd, env=None):
    """The one way build-web.py, build-scene-runtime.py and this script start a command."""
    started = time.monotonic()
    # A caller's PWD belongs to its own working directory; strip it when changing
    # directory so tools that read PWD (like GNU Make under cmd.exe on Windows)
    # never inherit a stale directory.
    run_env = dict(os.environ if env is None else env)
    run_env.pop('PWD', None)
    subprocess.run([program(str(args[0]), run_env), *map(str, args[1:])], cwd=cwd, env=run_env, check=True)
    print(f'{" ".join(map(str, args))}: {time.monotonic() - started:.1f}s', flush=True)


def git(*args, root, data=None):
    """git's output, or its own words for why there is none."""
    try:
        done = subprocess.run(('git', *args), cwd=root, input=data, capture_output=True,
                              encoding='utf-8', errors='surrogateescape')
    except FileNotFoundError:
        raise SystemExit('git not found: the SDK is keyed by the files git lists')
    if done.returncode:
        raise SystemExit(f'git {args[0]} failed in {root} (exit {done.returncode}):\n{done.stderr.strip()}')
    return done.stdout


def listed(root, *options):
    return [path for path in git('ls-files', '-z', *options, root=root).split('\0') if path]


def editor_file(path):
    return any(fnmatch.fnmatchcase(path.rsplit('/', 1)[-1], pattern) for pattern in EDITOR_FILES)


def protoc(env):
    """The protoc the SDK's Makefile generates with: the file SDK_PROTOC names and the version it reports,
    or '' for the one the Makefile downloads (the Makefile, an input, names its version). The Makefile
    looks a relative path up from the SDK's folder and this script from the folder it is started in, so
    SDK_PROTOC is a name on PATH or an absolute path."""
    named = env.get('SDK_PROTOC', '')
    if not named:
        return ''
    if os.path.dirname(named) and not os.path.isabs(named):
        raise SystemExit(f'SDK_PROTOC={named} is a relative path: give a name on PATH or an absolute path')
    found = shutil.which(named, path=env.get('PATH'))
    if not found:
        raise SystemExit(f'SDK_PROTOC={named} is not an executable on PATH or a path to one')
    try:
        version = subprocess.run((found, '--version'), capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(f'SDK_PROTOC={named}: {found} --version does not run ({error})')
    return f'{os.path.realpath(found)} {version}'


def inputs(env, root):
    """Markdown is no input: the install and the build read none of it. Nor is a file git does not track
    that an editor keeps beside one it has open (EDITOR_FILES): it comes and goes with the editor."""
    files = {}
    for row in listed(root, '--stage', '--', *INPUTS):
        attributes, path = row.split('\t', 1)
        if not path.endswith('.md'):
            files[path] = attributes.split()[1]
    if not files:
        raise SystemExit('The SDK has no tracked files here: run from a checkout')
    changed = [path for path in listed(root, '--modified', '--others', '--exclude-standard', '--', *INPUTS)
               if not path.endswith('.md') and (path in files or not editor_file(path))]
    # git reads one path per line and unquotes a line that starts with a quote: such a name is keyed as gone.
    present = [path for path in changed if (Path(root) / path).is_file() and '\n' not in path and not path.startswith('"')]
    blobs = git('hash-object', '--stdin-paths', root=root, data=''.join(path + '\n' for path in present)).split()
    files.update({path: None for path in changed})
    files.update(zip(present, blobs, strict=True))
    return {'files': files, 'protoc': protoc(env), 'platform': f'{sys.platform}-{platform.machine()}'}


def digest(path):
    with open(path, 'rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def node(env):
    """The Node.js on PATH, as it names itself: the one the install and build run with."""
    found = shutil.which('node', path=env.get('PATH'))
    if not found:
        raise SystemExit("node not found: the SDK's install and build run with Node.js")
    try:
        return subprocess.run((found, '--version'), capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(f'{found} --version does not run ({error})')


def key(read, node):
    """What an archive is kept under: the inputs `read`, the Node.js that installs and builds, and what decides
    what an archive has to hold, this script and the list of inputs it reads."""
    return hashlib.sha256(json.dumps([read, node, digest(__file__), INPUTS], sort_keys=True).encode()).hexdigest()


def written(root, since):
    """{path: sha256} of what an install and build that started at `since` wrote outside node_modules: each
    file in TREES that git does not track and that was written from then on. A file that was there before,
    as a scratch file git ignores is, is none of it, nor is a file an editor keeps beside one it has open.
    Windows gives a copy the write time of its source: a file the build copies from one older than the
    build is none of it there, so stale() does not watch that file (the build's one such copy is the
    playground's dcl-sdk.package.json, which nothing built from this SDK reads)."""
    files = {}
    for path in listed(root, '--others', '-x', 'node_modules', '--', *TREES):
        file = Path(root) / path
        if file.is_file() and not editor_file(path) and file.stat().st_mtime_ns >= since:
            files[path] = digest(file)
    return files


def installed(root):
    """{path: what the install left there}: pnpm's record of each of the two installs by its sha256, and
    '' for the node_modules folder of each package of the SDK's workspace that has one."""
    root = Path(root)
    records = {f'{tree}/node_modules/.modules.yaml' for tree in (SDK, 'library/protocol')}
    members = (*(root / SDK / 'packages/@dcl').glob('*/node_modules'), root / 'library/hashing/node_modules')
    return {**{path: digest(root / path) for path in records if (root / path).is_file()},
            **{folder.relative_to(root).as_posix(): '' for folder in members if folder.is_dir()}}


def differing(before, after):
    names = sorted(path for path in before['files'].keys() | after['files'].keys()
                   if before['files'].get(path, '') != after['files'].get(path, ''))
    names += [name for name in ('protoc', 'platform') if before[name] != after[name]]
    return ', '.join(names[:5]) + (f' and {len(names) - 5} more' if len(names) > 5 else '')


def recorded(root):
    """The record a finished install and build left, or None where no file reads as one."""
    try:
        record = json.loads((Path(root) / RECORD).read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict) or record.get('format') != FORMAT:
        return None
    read, left, wrote = (record.get(name) for name in ('inputs', 'installed', 'outputs'))
    if not (isinstance(read, dict) and isinstance(read.get('files'), dict) and {'protoc', 'platform'} <= read.keys()
            and all(isinstance(part, dict) and all(isinstance(value, str) for value in part.values())
                    for part in (left, wrote))):
        return None
    return record


def stale(read, root):
    """Why the SDK on disk is not built from the inputs `read`, or None when it is."""
    record = recorded(root)
    if record is None:
        return 'no finished install and build is recorded'
    if record['inputs'] != read:
        return f'{differing(record["inputs"], read)} changed since the last finished build'
    left = installed(root)
    for path, value in record['installed'].items():
        if left.get(path) != value:
            return f'{path} is not what the last finished install left'
    for path, expected in record['outputs'].items():
        file = Path(root) / path
        if not file.is_file():
            return f'{path} is missing'
        if digest(file) != expected:
            return f'{path} is not the file the last finished build wrote'
    return None


def newer(file, root):
    """Whether the SDK was installed and built after `file` was written; a missing `file` is older than any build."""
    try:
        return file.stat().st_mtime_ns < (Path(root) / RECORD).stat().st_mtime_ns
    except FileNotFoundError:
        return True


def startable(env, root):
    """Stops where an install and build cannot start."""
    if not shutil.which('make', path=env.get('PATH')):
        raise SystemExit("make not found: the SDK's install and build (library/js-sdk-toolchain/Makefile) run "
                         'with GNU make')
    # (the Makefile downloads its protoc only where the one it downloaded before is not there)
    downloaded = Path(root, SDK, 'node_modules/.bin/protobuf/bin', 'protoc.exe' if WINDOWS else 'protoc')
    if not env.get('SDK_PROTOC') and not os.access(downloaded, os.X_OK):
        missing = [tool for tool in ('curl', 'unzip') if not shutil.which(tool, path=env.get('PATH'))]
        if missing:
            raise SystemExit(f"{' and '.join(missing)} not found: without SDK_PROTOC the SDK's Makefile downloads "
                             'its protoc with curl and unzip. Install them, or set SDK_PROTOC to an installed '
                             'protoc (SDK_PROTOC=protoc)')


def due(env, root):
    """Why an install and build is due, or None."""
    return stale(inputs(env, root), root)


def stop_if_unstartable(env, root):
    """Stops where an install and build is due and cannot start: for a long build to call first."""
    if due(env, root):
        startable(env, root)


@contextlib.contextmanager
def locked(root):
    """One install and build per checkout at a time: the second waits, then finds the first one's record.
    Windows has no flock and takes no lock: there the desktop workflow's job and build-web.py each start
    one build."""
    path = Path(root, git('rev-parse', '--git-path', LOCK, root=root).strip())
    with open(path, 'a') as handle:
        if not WINDOWS:
            import fcntl
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print('Waiting for another install and build of the SDK in this checkout', flush=True)
                fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def started(root):
    """The start of a build, on the clock that times the files it writes: the time the file system gives a
    file written in the SDK's node_modules now."""
    marker = Path(root) / START
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_bytes(b'')
    try:
        return marker.stat().st_mtime_ns
    finally:
        marker.unlink()


def ensure(env, root):
    """Install and build the SDK unless it is built from these sources; True when it was built. It stops
    when an input changed while it built: a source edited then may not be in the build, and a file the
    install rewrites would have every run build again."""
    with locked(root):
        read = inputs(env, root)
        reason = stale(read, root)
        if not reason:
            print('The SDK is installed and built from these sources', flush=True)
            return False
        print(f'Installing and building the SDK: {reason}', flush=True)
        startable(env, root)
        record = Path(root) / RECORD
        record.unlink(missing_ok=True)
        since = started(root)
        run('make', 'install', cwd=Path(root) / SDK, env=env)
        run('make', 'build', cwd=Path(root) / SDK, env=env)
        outputs = written(root, since)
        after = inputs(env, root)
        if after != read:
            raise SystemExit(f'The SDK is not recorded as built from these sources: {differing(read, after)} '
                             'changed during the build. Run it again; if the same file is named again, the '
                             'install or the build rewrites it and the file has to be committed as they leave it.')
        record.parent.mkdir(parents=True, exist_ok=True)
        record.write_text(json.dumps({'format': FORMAT, 'inputs': read, 'installed': installed(root),
                                      'outputs': outputs}, sort_keys=True))
        return True


def pack(archive, env, root):
    """Only what the install and build wrote, the node_modules folders the install filled and the files of
    the record: no tracked file, so none takes its bytes or time from an archive, and no other file git does
    not track there. And only of an SDK built from these sources: the archive is kept under their key."""
    if reason := stale(inputs(env, root), root):
        raise SystemExit(f'No archive of an SDK that is not built from these sources: {reason}')
    record = recorded(root)
    folders = sorted({path.removesuffix('/.modules.yaml') for path in record['installed']})
    names = [*listed(root, '--others', '--', *folders), *record['outputs']]
    Path(archive).parent.mkdir(parents=True, exist_ok=True)
    # Uncompressed: the cache that keeps the archive compresses it.
    with tarfile.open(archive, 'w') as tar:
        for name in names:
            # (git names a folder that holds a repository of its own, with a slash)
            tar.add(Path(root) / name, arcname=name.rstrip('/'), recursive=name.endswith('/'))
    return len(names)


def unpack(archive, root):
    """(placed, left): a path that is on disk, as every tracked file of a checkout is, keeps its bytes and time.
    A member lands in TREES, by its name and by the folder it is written to (no link stands in its path), and
    a link points inside the checkout."""
    root, placed, left = Path(os.path.realpath(root)), 0, 0
    with tarfile.open(archive) as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            if (path.is_absolute() or '..' in path.parts or not any(path.is_relative_to(tree) for tree in TREES)
                    or Path(os.path.realpath(root / path.parent)) != root / path.parent):
                raise SystemExit(f'{archive} holds {member.name}, which is not in {", ".join(TREES)}')
            if os.path.lexists(root / path):
                left += 1
                continue
            try:
                tar.extract(member, root, filter='data')
            except tarfile.FilterError as error:
                raise SystemExit(f'{archive} holds {member.name}, which is not placed: {error}')
            placed += 1
    return placed, left


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('command', nargs='?', choices=('check', 'key', 'pack', 'unpack'))
    parser.add_argument('archive', nargs='?', type=Path, help='the file pack writes and unpack reads')
    parser.add_argument('--newer-than', type=Path, metavar='FILE',
                        help='check: exit 1 too when the SDK was built after FILE was written, or FILE is missing')
    args = parser.parse_args()
    if (args.archive is None) == (args.command in ('pack', 'unpack')):
        parser.error('pack and unpack take the archive, and nothing else does')
    if args.newer_than and args.command != 'check':
        parser.error('--newer-than goes with check')
    if args.command == 'key':
        print(key(inputs(os.environ, ROOT), node(os.environ)))
    elif args.command == 'check':
        reason = due(os.environ, ROOT)
        if not reason and args.newer_than and newer(args.newer_than, ROOT):
            print(f'The SDK was installed and built after {args.newer_than} was written')
            return 1
        print(f'The SDK is not built from these sources: {reason}' if reason
              else 'The SDK is installed and built from these sources')
        return 1 if reason else 0
    elif args.command == 'pack':
        print(f'{pack(args.archive.resolve(), os.environ, ROOT)} files the install and build wrote -> {args.archive}')
    elif args.command == 'unpack':
        placed, left = unpack(args.archive.resolve(), ROOT)
        print(f'{args.archive}: {placed} files placed, {left} left as they are on disk')
    else:
        try:
            ensure(os.environ, ROOT)
        except subprocess.CalledProcessError as error:
            raise SystemExit(f'The SDK is not built: {" ".join(map(str, error.cmd))} exited {error.returncode}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
