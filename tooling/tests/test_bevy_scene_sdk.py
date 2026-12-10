"""apps/bevy-explorer/scene-sdk.py: when the SDK the Explorer's scenes are built with is installed and built,
when the one on disk is kept, and how the build scripts that ask it start a command."""
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('bevy_build', REPO / 'apps/bevy-explorer/build-web.py')
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)
artifact = build.artifact
# What the fake build of the SDK writes: a file in each tree the real one writes to.
SDK_OUTPUTS = ('library/protocol/out-js/sdk-components.gen.js', 'library/hashing/dist/index.js',
               *(f'{build.sdk.SDK}/packages/@dcl/{output}' for output in (
                   'ecs/dist/index.js', 'sdk-commands/dist/index.js', 'sdk/index.js', 'js-runtime/apis.d.ts',
                   'playground-assets/dist/playground/sdk/dcl-sdk.package.json')))


def write_sdk_outputs(case, value='built'):
    for output in SDK_OUTPUTS:
        case.write(output, value)


def ignore_sdk_outputs(case):
    """What the install and build of the SDK write is ignored by git, as in the tree."""
    sdk = build.sdk.SDK + '/'
    case.write(sdk + '.gitignore', 'node_modules\ndist\ntmp\npackages/@dcl/sdk/index.js\npackages/@dcl/js-runtime/apis.d.ts\n')
    case.write('library/protocol/.gitignore', 'out-*\n')
    case.write('library/hashing/.gitignore', 'dist/\nnode_modules/\n')
    subprocess.run(['git', 'add', '.'], cwd=case.root, check=True)


def find_build_tools(case):
    """Tools to be found, never run, first on the test's PATH: the SDK's build asks for make before it starts,
    and for curl and unzip where no protoc is named. No SDK_PROTOC of the developer's shell reaches the test.
    Gives their folder."""
    for tool in ('make', 'curl', 'unzip'):
        case.write(f'.cache/tools/{tool}', '#!/bin/sh\nexit 1\n').chmod(0o755)
    tools = case.root / '.cache/tools'
    environment = patch.dict(os.environ, {'PATH': str(tools) + os.pathsep + os.environ['PATH']})
    environment.start()
    case.addCleanup(environment.stop)
    os.environ.pop('SDK_PROTOC', None)
    return tools


class SceneSdkTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.cache = self.root / '.cache/bevy-engine'
        self.source = self.root / artifact.SOURCE
        self.write(artifact.PROTO + 'decentraland/example.proto', 'input')
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        subprocess.run(['git', 'add', '.'], cwd=self.root, check=True)
        self.tools = find_build_tools(self)

    def write(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value if isinstance(value, bytes) else value.encode())
        return path

    def sdk_outputs(self, value='built'):
        write_sdk_outputs(self, value)

    def sdk_ignores(self):
        ignore_sdk_outputs(self)

    def sdk_fixture(self):
        """A tracked SDK whose install and build write, as the real ones do, only files git ignores; returns
        (the make calls of one prepare_node, every call of the last one, what the fake make does)."""
        sdk = build.sdk.SDK + '/'
        self.write(sdk + 'Makefile', 'input')
        self.sdk_ignores()
        calls, during = [], {}

        def command(*args, **kwargs):
            if args == ('make', 'install'):
                during.pop('install', lambda: None)()
                # what pnpm leaves: its record of each install, and a folder in each package of the workspace
                for record in (sdk, 'library/protocol/'):
                    self.write(record + 'node_modules/.modules.yaml', 'installed')
                self.write('library/hashing/node_modules/@noble/hashes/package.json', '{}')
            calls.append((args, kwargs))
            if args == ('make', 'build'):
                self.sdk_outputs()
                during.pop('build', lambda: None)()

        def prepare(**env):
            calls.clear()
            with ThreadPoolExecutor(max_workers=2) as pool:
                for installation in build.prepare_node(pool, env):
                    installation.result()
            return [args for args, _ in calls if args[0] == 'make']
        for patched in (patch.object(build, 'ROOT', self.root), patch.object(build, 'run', side_effect=command),
                        patch.object(build.sdk, 'run', side_effect=command), patch.dict(os.environ, {'PNPM': 'pnpm'})):
            patched.start()
            self.addCleanup(patched.stop)
        return prepare, calls, during

    BUILT = [('make', 'install'), ('make', 'build')]

    def test_the_scenes_install_after_the_sdk_and_an_sdk_built_from_the_same_sources_is_kept(self):
        prepare, calls, during = self.sdk_fixture()
        sdk = build.sdk.SDK + '/'
        during['install'] = lambda: time.sleep(0.2)  # an install that does not wait for the SDK lands first
        self.assertEqual(prepare(), self.BUILT)
        ran = [args for args, _ in calls]
        for scene in ('react-web/bridge-scene', 'movement-scene'):
            self.assertLess(ran.index(('make', 'build')),
                            ran.index(('pnpm', '--dir', scene, 'install', '--frozen-lockfile', '--ignore-scripts')))
        self.assertIn(('pnpm', '--dir', 'react-web', 'install', '--frozen-lockfile', '--ignore-scripts'), ran)
        # make runs in the SDK's folder, with the environment of the build
        self.assertEqual([kwargs for args, kwargs in calls if args[0] == 'make'],
                         [{'cwd': self.root / sdk.rstrip('/'), 'env': {}}] * 2)
        self.assertEqual(prepare(), [])
        self.assertEqual(len(calls), 3)
        # an edit not yet staged, a new file, a deleted one: built again each time, and kept after
        self.write(sdk + 'Makefile', 'edited')
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])
        added = self.write(sdk + 'packages/@dcl/ecs/src/new.ts', 'new')
        self.assertEqual(prepare(), self.BUILT)
        added.unlink()
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])
        # an ignored file (what the install and build leave) is not an input
        self.write(sdk + 'node_modules/left.js', 'output')
        self.assertEqual(prepare(), [])
        # nor is a file of the SDK's tests, docs or playground package, tracked or not
        for name in ('test/snapshots/package-lock.json', 'docs/notes.md', 'packages/@dcl/playground-assets/package.json'):
            self.write(sdk + name, 'changed')
            subprocess.run(['git', 'add', sdk + name], cwd=self.root, check=True)
            self.assertEqual(prepare(), [])
        # nor is markdown in a folder of sources, tracked or not: the web app's fingerprint leaves it out too
        read = build.sdk.inputs({}, self.root)
        for name in ('packages/@dcl/ecs/README.md', 'packages/@dcl/sdk/docs/notes.md'):
            self.write(sdk + name, 'prose')
            self.assertEqual(prepare(), [])
            subprocess.run(['git', 'add', sdk + name], cwd=self.root, check=True)
            self.assertEqual(prepare(), [])
            self.assertEqual(build.sdk.inputs({}, self.root), read)
        # the lock is no file of the SDK's tree
        self.assertTrue((self.root / '.git' / build.sdk.LOCK).is_file())

    def test_the_sdk_is_keyed_by_the_protoc_file_and_the_platform_not_by_the_name_given(self):
        prepare, _, _ = self.sdk_fixture()
        tools = []
        for folder in ('first', 'second'):
            protoc = self.root / '.cache' / folder / 'protoc'
            protoc.parent.mkdir(parents=True)
            for tool in (protoc, protoc.with_name('make')):
                tool.write_text('#!/bin/sh\n')
                tool.chmod(0o755)
            tools.append(protoc)
        first, second = ({'PATH': str(protoc.parent)} for protoc in tools)
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(SDK_PROTOC='protoc', **first), self.BUILT)
        self.assertEqual(prepare(SDK_PROTOC='protoc', **first), [])
        # the same file by its path is the same protoc; the same name for another file is not
        self.assertEqual(prepare(SDK_PROTOC=str(tools[0]), **second), [])
        self.assertEqual(prepare(SDK_PROTOC='protoc', **second), self.BUILT)
        with self.assertRaisesRegex(SystemExit, 'SDK_PROTOC=absent is not an executable'):
            prepare(SDK_PROTOC='absent', **second)
        # the same file answering another version is another protoc
        tools[1].write_text('#!/bin/sh\necho libprotoc 99.0\n')
        self.assertEqual(build.sdk.due({'SDK_PROTOC': 'protoc', **second}, self.root),
                         'protoc changed since the last finished build')
        self.assertEqual(prepare(SDK_PROTOC='protoc', **second), self.BUILT)
        tools[1].write_text('#!/bin/sh\nexit 3\n')
        with self.assertRaisesRegex(SystemExit, 'SDK_PROTOC=protoc: .*protoc --version does not run'):
            prepare(SDK_PROTOC='protoc', **second)
        tools[1].write_text('#!/bin/sh\necho libprotoc 99.0\n')
        with patch.object(build.sdk.platform, 'machine', return_value='another'):
            self.assertEqual(prepare(SDK_PROTOC='protoc', **second), self.BUILT)
            self.assertEqual(prepare(SDK_PROTOC='protoc', **second), [])

    def test_an_sdk_whose_outputs_are_not_the_ones_its_last_build_wrote_is_built_again(self):
        prepare, _, during = self.sdk_fixture()
        sdk = build.sdk.SDK + '/'
        self.assertEqual(prepare(), self.BUILT)
        for output in SDK_OUTPUTS:
            with self.subTest(output=output):
                # the same bytes written again are the same output; other bytes, or none, are not
                self.write(output, 'built')
                self.assertEqual(prepare(), [])
                self.write(output, 'other')
                self.assertEqual(build.sdk.due({}, self.root), f'{output} is not the file the last finished build wrote')
                self.assertEqual(prepare(), self.BUILT)
                (self.root / output).unlink()
                self.assertEqual(build.sdk.due({}, self.root), f'{output} is missing')
                self.assertEqual(prepare(), self.BUILT)
        # every file the build wrote counts, not one per package
        extra = self.root / sdk / 'packages/@dcl/sdk-commands/dist/commands/build/index.js'
        during['build'] = lambda: self.write(extra.relative_to(self.root).as_posix(), 'built')
        (self.root / build.sdk.RECORD).unlink()
        self.assertEqual(prepare(), self.BUILT)
        extra.write_text('other')
        self.assertEqual(prepare(), self.BUILT)
        # a build made by hand from other sources, which are then put back: the sources match, the outputs do not
        self.write(sdk + 'Makefile', 'edited')
        self.sdk_outputs('built from the edit')
        self.write(sdk + 'Makefile', 'input')
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])

    def test_a_file_the_build_did_not_write_is_no_output_of_it(self):
        prepare, _, _ = self.sdk_fixture()
        sdk = build.sdk.SDK + '/'
        # a scratch file git ignores, there before the build
        scratch = self.write(sdk + 'tmp/scene/notes.txt', 'scratch')
        os.utime(scratch, ns=(1_000_000_000, 1_000_000_000))
        self.assertEqual(prepare(), self.BUILT)
        record = json.loads((self.root / build.sdk.RECORD).read_text())
        self.assertEqual(set(record['outputs']), set(SDK_OUTPUTS))
        scratch.write_text('changed')
        self.assertEqual(prepare(), [])
        scratch.unlink()
        self.assertEqual(prepare(), [])
        # one written after the build is none either
        self.write(sdk + 'tmp/scene/later.txt', 'scratch')
        self.assertEqual(prepare(), [])

    def test_a_copy_that_keeps_the_time_of_its_source_does_not_stop_the_build(self):
        # Windows gives a copied file the write time of its source: the build's copy of the tracked
        # packages/@dcl/sdk/package.json, the last file it writes, is then older than the build.
        prepare, _, during = self.sdk_fixture()
        copy = self.root / SDK_OUTPUTS[-1]
        during['build'] = lambda: os.utime(copy, ns=(1_000_000_000, 1_000_000_000))
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])
        # every other file the build wrote is in the record; the copy is not, so it is not watched
        record = json.loads((self.root / build.sdk.RECORD).read_text())
        self.assertEqual(set(record['outputs']), set(SDK_OUTPUTS[:-1]))
        copy.unlink()
        self.assertEqual(prepare(), [])

    def test_a_file_an_editor_keeps_beside_an_open_one_is_no_input_and_no_output(self):
        prepare, _, during = self.sdk_fixture()
        sdk = build.sdk.SDK + '/'
        folder = sdk + 'packages/@dcl/ecs/src/'
        self.write(folder + 'index.ts', 'source')
        subprocess.run(['git', 'add', folder], cwd=self.root, check=True)
        # vim's swap file is there before the build; while it runs, a second swap file, a backup and emacs'
        # autosave and lock (a link to no file) appear beside the source, and a swap file beside an output
        editor = [self.write(folder + '.index.ts.swp', 'swap')]

        def edit():
            editor.extend(self.write(folder + name, 'editor') for name in ('.index.ts.swo', 'index.ts~', '#index.ts#'))
            editor.append(self.write(sdk + 'packages/@dcl/ecs/dist/.index.js.swp', 'swap'))
            editor.append(self.root / folder / '.#index.ts')
            os.symlink('developer@host.1234', editor[-1])
        during['build'] = edit
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])
        record = json.loads((self.root / build.sdk.RECORD).read_text())
        self.assertEqual(set(record['outputs']), set(SDK_OUTPUTS))
        # the editor closes and its files go: the SDK is the one that was built
        for file in editor:
            file.unlink()
        self.assertEqual(prepare(), [])
        # a file git tracks is a source whatever its name, and any other new file is an input
        self.write(folder + 'kept~', 'tracked')
        subprocess.run(['git', 'add', folder], cwd=self.root, check=True)
        self.assertEqual(prepare(), self.BUILT)
        self.write(folder + 'kept~', 'edited')
        self.assertEqual(prepare(), self.BUILT)
        self.write(folder + 'index.ts.swap', 'new')
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])

    def test_a_bundle_made_before_the_sdk_was_built_is_older_than_it(self):
        prepare, _, _ = self.sdk_fixture()
        stamp = self.root / '.cache/bundle-stamp'
        self.assertTrue(build.sdk.newer(stamp, self.root))
        stamp.touch()
        os.utime(stamp, ns=(1_000_000_000, 1_000_000_000))
        self.assertEqual(prepare(), self.BUILT)
        self.assertTrue(build.sdk.newer(stamp, self.root))
        stamp.touch()
        os.utime(stamp, ns=((self.root / build.sdk.RECORD).stat().st_mtime_ns,) * 2)
        self.assertFalse(build.sdk.newer(stamp, self.root))

    def test_an_sdk_whose_installed_packages_are_gone_or_replaced_is_installed_and_built_again(self):
        prepare, _, _ = self.sdk_fixture()
        sdk = build.sdk.SDK + '/'
        self.assertEqual(prepare(), self.BUILT)
        # the protocol's and library/hashing's node_modules, where the record of the build is not
        for folder in ('library/protocol/node_modules', 'library/hashing/node_modules'):
            with self.subTest(removed=folder):
                shutil.rmtree(self.root / folder)
                self.assertEqual(build.sdk.due({}, self.root),
                                 folder + ('/.modules.yaml' if 'protocol' in folder else '')
                                 + ' is not what the last finished install left')
                self.assertEqual(prepare(), self.BUILT)
                self.assertEqual(prepare(), [])
        # an install made by hand leaves another record
        self.write(sdk + 'node_modules/.modules.yaml', 'installed by hand')
        self.assertEqual(build.sdk.due({}, self.root), sdk + 'node_modules/.modules.yaml is not what the last finished install left')
        self.assertEqual(prepare(), self.BUILT)
        # the SDK's own node_modules holds the record
        shutil.rmtree(self.root / sdk / 'node_modules')
        self.assertEqual(build.sdk.due({}, self.root), 'no finished install and build is recorded')
        self.assertEqual(prepare(), self.BUILT)

    def test_a_record_that_does_not_read_as_one_is_no_record_and_an_error_in_the_check_is_not_hidden(self):
        prepare, _, _ = self.sdk_fixture()
        self.assertEqual(prepare(), self.BUILT)
        record = self.root / build.sdk.RECORD
        kept = record.read_text()
        self.assertEqual(json.loads(kept)['format'], build.sdk.FORMAT)
        # a record of another format, or of none, is one this script did not write
        other, without = {**json.loads(kept), 'format': build.sdk.FORMAT + 1}, json.loads(kept)
        del without['format']
        for text in ('', 'not json', '[]', '{}', json.dumps({'inputs': {'files': {}}, 'installed': {}, 'outputs': {}}),
                     json.dumps({**json.loads(kept), 'outputs': {SDK_OUTPUTS[0]: 7}}),
                     json.dumps({**json.loads(kept), 'installed': None}), json.dumps(other), json.dumps(without)):
            with self.subTest(record=text[:40]):
                record.write_text(text)
                self.assertEqual(build.sdk.due({}, self.root), 'no finished install and build is recorded')
        record.write_text(kept)
        self.assertIsNone(build.sdk.due({}, self.root))
        with patch.object(build.sdk, 'digest', side_effect=TypeError('a programming error')):
            with self.assertRaisesRegex(TypeError, 'a programming error'):
                build.sdk.due({}, self.root)

    def test_a_failed_build_and_one_whose_sources_changed_under_it_leave_no_sdk_to_keep(self):
        prepare, _, during = self.sdk_fixture()
        sdk = build.sdk.SDK + '/'
        self.assertEqual(prepare(), self.BUILT)

        def fail():
            raise subprocess.CalledProcessError(2, 'make')
        # it fails after it wrote every output, over the outputs and the record of the build before
        self.write(sdk + 'Makefile', 'edited')
        during['build'] = fail
        with self.assertRaises(subprocess.CalledProcessError):
            prepare()
        self.assertFalse((self.root / build.sdk.RECORD).exists())
        self.write(sdk + 'Makefile', 'input')
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])
        # a source edited while the build runs may not be in it, and a file the install rewrites would be
        # rewritten by every run: the run stops and names the file, and the next one builds
        self.write(sdk + 'Makefile', 'edited')
        during['build'] = lambda: self.write(sdk + 'package.json', 'edited during the build')
        with self.assertRaisesRegex(SystemExit, f'not recorded as built from these sources: {sdk}package.json '
                                                'changed during the build'):
            prepare()
        self.assertFalse((self.root / build.sdk.RECORD).exists())
        self.assertEqual(prepare(), self.BUILT)
        self.assertEqual(prepare(), [])

    def test_two_builds_in_one_checkout_do_not_interleave(self):
        self.sdk_fixture()
        running, most, made = [], [], []

        def command(*args, **kwargs):
            running.append(args)
            most.append(len(running))
            time.sleep(0.2)
            if args == ('make', 'build'):
                self.sdk_outputs()
            running.remove(args)
            made.append(args)
        with patch.object(build.sdk, 'run', side_effect=command), ThreadPoolExecutor(max_workers=2) as pool:
            builds = [pool.submit(build.sdk.ensure, {}, self.root) for _ in range(2)]
            self.assertEqual(sorted(done.result() for done in builds), [False, True])
        # the second waited for the first, then kept what it built
        self.assertEqual(made, self.BUILT)
        self.assertEqual(max(most), 1)

    def test_a_lock_that_cannot_be_taken_stops_the_build(self):
        import fcntl
        prepare, _, _ = self.sdk_fixture()
        with patch.object(fcntl, 'flock', side_effect=OSError(37, 'No locks available')):
            with self.assertRaisesRegex(OSError, 'No locks available'):
                prepare()
        self.assertEqual(prepare(), self.BUILT)

    def test_a_build_stops_before_it_starts_where_no_protoc_is_named_and_none_can_be_downloaded(self):
        # Without SDK_PROTOC the SDK's Makefile downloads its protoc with curl and unzip.
        prepare, calls, _ = self.sdk_fixture()
        only_make = self.root / '.cache/only-make'
        only_make.mkdir()
        shutil.copy2(self.tools / 'make', only_make / 'make')
        with self.assertRaisesRegex(SystemExit, 'curl and unzip not found: without SDK_PROTOC .* downloads'):
            prepare(PATH=str(only_make))
        shutil.copy2(self.tools / 'curl', only_make / 'curl')
        with self.assertRaisesRegex(SystemExit, '^unzip not found'):
            prepare(PATH=str(only_make))
        self.assertEqual([args for args, _ in calls if args[0] == 'make'], [])
        # a protoc that is named needs neither
        (only_make / 'curl').unlink()
        self.write('.cache/only-make/protoc', '#!/bin/sh\n').chmod(0o755)
        self.assertEqual(prepare(SDK_PROTOC='protoc', PATH=str(only_make)), self.BUILT)
        # with both tools, none has to be named
        self.assertEqual(prepare(PATH=str(self.tools)), self.BUILT)
        # nor where the protoc an earlier install downloaded is there: the Makefile downloads only where it is not
        (only_make / 'protoc').unlink()
        self.write(build.sdk.SDK + '/Makefile', 'edited')
        with self.assertRaisesRegex(SystemExit, 'curl and unzip not found'):
            prepare(PATH=str(only_make))
        self.write(build.sdk.SDK + '/node_modules/.bin/protobuf/bin/protoc', '#!/bin/sh\n').chmod(0o755)
        self.assertEqual(prepare(PATH=str(only_make)), self.BUILT)
        build.sdk.stop_if_unstartable({'PATH': str(only_make)}, self.root)

    def test_a_protoc_named_by_a_relative_path_is_refused(self):
        # The Makefile would look it up from the SDK's folder, this script from the one it is started in.
        prepare, calls, _ = self.sdk_fixture()
        protoc = self.write('.cache/tools/protoc', '#!/bin/sh\n')
        protoc.chmod(0o755)
        for named in ('.cache/tools/protoc', './protoc', os.path.join('..', 'protoc')):
            with self.subTest(named=named), self.assertRaisesRegex(SystemExit, 'is a relative path'):
                prepare(SDK_PROTOC=named, PATH=str(self.tools))
        self.assertEqual([args for args, _ in calls if args[0] == 'make'], [])
        self.assertEqual(prepare(SDK_PROTOC=str(protoc), PATH=str(self.tools)), self.BUILT)
        self.assertEqual(prepare(SDK_PROTOC='protoc', PATH=str(self.tools)), [])

    def test_the_start_of_a_build_is_the_time_the_file_system_gives_a_file(self):
        # What a build writes carries the time of the file system, which a file server keeps by its own clock:
        # a machine whose clock is an hour ahead of it must not take every output for older than the build.
        prepare, _, _ = self.sdk_fixture()
        now_ns, now = time.time_ns, time.time
        with patch.object(time, 'time_ns', lambda: now_ns() + 3600 * 10**9), patch.object(time, 'time', lambda: now() + 3600):
            self.assertEqual(prepare(), self.BUILT)
            self.assertEqual(prepare(), [])
        record = json.loads((self.root / build.sdk.RECORD).read_text())
        self.assertEqual(set(record['outputs']), set(SDK_OUTPUTS))
        # the file that gave the time is no file of the install
        self.assertFalse((self.root / build.sdk.START).exists())

    def test_a_missing_make_stops_the_web_build_before_anything_is_compiled(self):
        prepare, calls, _ = self.sdk_fixture()
        # no tool is on PATH here: an SDK_PROTOC of the environment, as the Nix shells export, would be the first
        # one found missing
        with patch.object(build.sdk.shutil, 'which', return_value=None), patch.object(build, 'SOURCE', self.source), \
                patch.dict(os.environ, {'SDK_PROTOC': ''}):
            with self.assertRaisesRegex(SystemExit, 'make not found'):
                build.web(engine_cache=self.cache)
            self.assertEqual(calls, [])
            # an SDK that is built needs no make
        self.assertEqual(prepare(), self.BUILT)
        with patch.object(build.sdk.shutil, 'which', return_value=None):
            build.sdk.stop_if_unstartable({}, self.root)

    def test_the_scene_runtime_build_takes_the_same_answer_and_builds_the_sdk_only_when_told_to(self):
        spec = importlib.util.spec_from_file_location('scene_runtime', REPO / 'apps/bevy-explorer/build-scene-runtime.py')
        runtime = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runtime)
        prepare, _, _ = self.sdk_fixture()
        calls = []

        def command(*args, **kwargs):
            calls.append((args, kwargs['cwd']))
            if args == ('make', 'build'):
                self.sdk_outputs()
            elif args[0] == 'sh':
                raise InterruptedError('the SDK is settled before the guest is built')
        with patch.object(runtime, 'ROOT', self.root), patch.object(runtime.sdk, 'run', side_effect=command), \
                patch.dict(os.environ, {'SDK_PROTOC': ''}):
            # not built, and not told to build it: it stops, and says what differs and what to pass
            with self.assertRaisesRegex(SystemExit, r'no finished install and build is recorded\): pass --sdk'):
                runtime.build(self.root / 'out', with_sdk=False)
            self.assertEqual(calls, [])
            with self.assertRaises(InterruptedError):
                runtime.build(self.root / 'out', with_sdk=True)
            sdk = self.root / build.sdk.SDK
            self.assertEqual(calls[:2], [(('make', 'install'), sdk), (('make', 'build'), sdk)])
            # built by either script, it is built for both
            calls.clear()
            for with_sdk in (False, True):
                with self.assertRaises(InterruptedError):
                    runtime.build(self.root / 'out', with_sdk=with_sdk)
            self.assertEqual([args[0] for args, _ in calls], ['sh', 'sh'])
            self.assertEqual(prepare(SDK_PROTOC=''), [])

    def test_a_git_failure_is_reported_in_gits_words(self):
        # (git looks no higher than a ceiling from a folder below it)
        with tempfile.TemporaryDirectory() as outside, patch.dict(os.environ, {'GIT_CEILING_DIRECTORIES': outside}):
            inside = Path(outside) / 'checkout'
            inside.mkdir()
            # (the helper's words, then whatever git wrote, in the language git speaks here)
            with self.assertRaisesRegex(SystemExit, r'^git ls-files failed in .+ \(exit \d+\):\n.+'):
                build.sdk.inputs({}, inside)

    def test_the_sdk_archive_holds_only_what_git_does_not_track_and_never_replaces_a_file(self):
        prepare, _, _ = self.sdk_fixture()
        sdk = build.sdk.SDK + '/'
        self.assertEqual(prepare(), self.BUILT)
        # what neither the install nor the build wrote is not archived, whether git ignores it or not
        self.write(sdk + 'tmp/scene/node_modules/left.js', 'scratch')
        # two names of one file in node_modules, as pnpm links a package from its store
        linked = [self.root / sdk / 'node_modules/.pnpm/a/package.json', self.root / sdk / 'node_modules/a/package.json']
        self.write(linked[0].relative_to(self.root).as_posix(), '{"name": "a"}')
        linked[1].parent.mkdir(parents=True)
        os.link(linked[0], linked[1])
        archive = self.root / '.cache/scene-sdk.tar'
        build.sdk.pack(archive, {}, self.root)
        with tarfile.open(archive) as tar:
            names = set(tar.getnames())
            self.assertEqual(sum(member.islnk() for member in tar), 1)
        self.assertFalse(any(name.startswith(sdk + 'tmp/') for name in names))
        tracked = set(filter(None, subprocess.run(['git', 'ls-files', '-z'], cwd=self.root, capture_output=True,
                                                  text=True, check=True).stdout.split('\0')))
        self.assertEqual(names & tracked, set())
        self.assertLessEqual({*SDK_OUTPUTS, build.sdk.RECORD, sdk + 'node_modules/.modules.yaml'}, names)
        # a new checkout: no output, and every tracked file with the time the checkout gave it
        subprocess.run(['git', 'clean', '-qfdx', '--', *build.sdk.TREES], cwd=self.root, check=True)
        self.assertEqual(build.sdk.due({}, self.root), 'no finished install and build is recorded')
        proto = self.root / artifact.PROTO / 'decentraland/example.proto'
        os.utime(proto, ns=(1_000_000_007, 1_000_000_007))
        os.utime(proto.parent, ns=(2_000_000_009, 2_000_000_009))
        self.assertEqual(build.sdk.unpack(archive, self.root), (len(names), 0))
        self.assertEqual([file.read_text() for file in linked], ['{"name": "a"}'] * 2)
        self.assertEqual(linked[0].stat().st_ino, linked[1].stat().st_ino)
        self.assertEqual(prepare(), [])
        self.assertEqual((proto.stat().st_mtime_ns, proto.parent.stat().st_mtime_ns), (1_000_000_007, 2_000_000_009))
        # an archive that does hold a file of the checkout leaves it, bytes and time
        with tarfile.open(archive, 'w') as tar:
            for name, data in ((artifact.PROTO + 'decentraland/example.proto', b'from the archive'),
                               ('library/protocol/out-js/new.js', b'new')):
                member = tarfile.TarInfo(name)
                member.size, member.mtime = len(data), 5
                tar.addfile(member, io.BytesIO(data))
        self.assertEqual(build.sdk.unpack(archive, self.root), (1, 1))
        self.assertEqual((proto.read_text(), proto.stat().st_mtime_ns), ('input', 1_000_000_007))
        self.assertEqual((self.root / 'library/protocol/out-js/new.js').read_text(), 'new')
        # only an SDK built from these sources is archived: the archive is kept under their key
        self.write(sdk + 'Makefile', 'edited')
        with self.assertRaisesRegex(SystemExit, 'not built from these sources: .*Makefile changed'):
            build.sdk.pack(archive, {}, self.root)
        for name in ('tooling/elsewhere.py', build.sdk.SDK + '/../../escape'):
            with self.subTest(name=name), tarfile.open(archive, 'w') as tar:
                tar.addfile(tarfile.TarInfo(name), io.BytesIO())
            with self.subTest(name=name), self.assertRaisesRegex(SystemExit, 'which is not in'):
                build.sdk.unpack(archive, self.root)
        # a link is placed only where it points inside the checkout, and no member is placed through one
        def link(name, target):
            member = tarfile.TarInfo(name)
            member.type, member.linkname = tarfile.SYMTYPE, target
            return member
        for members, refusal in (
                ([link('library/hashing/out', '../../tooling'), tarfile.TarInfo('library/hashing/out/elsewhere.py')], 'which is not in'),
                ([link('library/hashing/away', '/etc')], 'which is not placed'),
                ([link('library/hashing/above', '../../../above')], 'which is not placed')):
            with self.subTest(members=[member.name for member in members]):
                with tarfile.open(archive, 'w') as tar:
                    for member in members:
                        tar.addfile(member, io.BytesIO())
                with self.assertRaisesRegex(SystemExit, refusal):
                    build.sdk.unpack(archive, self.root)
                self.assertFalse((self.root / 'tooling/elsewhere.py').exists())
        for name in ('away', 'above'):
            self.assertFalse(os.path.lexists(self.root / 'library/hashing' / name))

    def test_the_key_of_an_archive_holds_the_sources_the_node_the_script_and_the_list_it_reads(self):
        self.sdk_fixture()
        read = build.sdk.inputs({}, self.root)
        own = build.sdk.key(read, 'v24.16.0')
        self.assertEqual(build.sdk.key(read, 'v24.16.0'), own)
        self.assertNotEqual(build.sdk.key(read, 'v24.17.0'), own)
        self.assertNotEqual(build.sdk.key({**read, 'platform': 'another'}, 'v24.16.0'), own)
        with patch.object(build.sdk, 'INPUTS', (*build.sdk.INPUTS, 'library/another/')):
            self.assertNotEqual(build.sdk.key(read, 'v24.16.0'), own)
        # of the files of this tree, the script alone is hashed: the list is in the key by its entries, so an
        # edit to another list of tooling/play-artifact.py leaves the key
        with patch.object(build.sdk, 'digest', return_value='of another script') as digested:
            self.assertNotEqual(build.sdk.key(read, 'v24.16.0'), own)
        self.assertEqual([call.args for call in digested.call_args_list], [(build.sdk.__file__,)])
        # the Node.js is the one on the PATH of the build, as it names itself
        self.write('.cache/tools/node', '#!/bin/sh\necho v24.16.0\n').chmod(0o755)
        self.assertEqual(build.sdk.node({'PATH': str(self.tools)}), 'v24.16.0')
        with self.assertRaisesRegex(SystemExit, 'node not found'):
            build.sdk.node({'PATH': str(self.root / 'nowhere')})
        self.write('.cache/tools/node', '#!/bin/sh\nexit 3\n').chmod(0o755)
        with self.assertRaisesRegex(SystemExit, '--version does not run'):
            build.sdk.node({'PATH': str(self.tools)})

    def unpack_step(self, archive):
        """Runs the step of the action that places a restored archive, as a runner does (bash -e -o pipefail),
        with this checkout as the workspace: the script and what it loads are the tree's, copied in."""
        from test_bevy_ci import action_steps, step_value
        (step,) = [step for step in action_steps(REPO / '.github/actions/bevy-explorer-scene-sdk/action.yml')
                   if step_value(step, 'id') == 'unpack']
        self.assertEqual(step_value(step, 'shell'), 'bash')
        for script in ('apps/bevy-explorer/scene-sdk.py', 'tooling/play-artifact.py', 'tooling/hud_shared_inputs.py'):
            self.write(script, (REPO / script).read_bytes())
        restored = self.root / '.cache/runner/scene-sdk.tar'
        restored.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(archive, restored)
        env = {**os.environ, 'GITHUB_WORKSPACE': str(self.root), 'RUNNER_TEMP': str(restored.parent),
               'KEY': 'bevy-scene-sdk-Linux-X64-' + 'c' * 64}
        return subprocess.run(['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step_value(step, 'run')],
                              env=env, capture_output=True, text=True)

    def test_the_action_fails_on_a_cached_sdk_these_sources_do_not_accept(self):
        # The step after it would build in the archive's place, and nothing would replace the entry.
        prepare, _, _ = self.sdk_fixture()
        self.assertEqual(prepare(), self.BUILT)
        archive = self.root / '.cache/scene-sdk.tar'
        build.sdk.pack(archive, {}, self.root)

        def clean():
            subprocess.run(['git', 'clean', '-qfdx', '--', *build.sdk.TREES], cwd=self.root, check=True)
        clean()
        done = self.unpack_step(archive)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn('files placed', done.stdout)
        self.assertIn('The SDK is installed and built from these sources', done.stdout)
        self.assertFalse((self.root / '.cache/runner/scene-sdk.tar').exists())
        # an archive in which a built file has other bytes than the record it carries
        damaged = self.root / '.cache/damaged.tar'
        with tarfile.open(archive) as source, tarfile.open(damaged, 'w') as target:
            for member in source:
                data = source.extractfile(member).read() if member.isfile() else b''
                if member.name == SDK_OUTPUTS[0]:
                    data, member.size = b'other', 5
                target.addfile(member, io.BytesIO(data))
        clean()
        done = self.unpack_step(damaged)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn(f'{SDK_OUTPUTS[0]} is not the file the last finished build wrote', done.stdout)
        self.assertRegex(done.stdout, r'::error::The cached SDK \(bevy-scene-sdk-Linux-X64-c{64}\) is not the one')
        # one the script refuses to place: the entry is named all the same
        refused = self.root / '.cache/refused.tar'
        with tarfile.open(refused, 'w') as tar:
            tar.addfile(tarfile.TarInfo('tooling/elsewhere.py'), io.BytesIO())
        clean()
        done = self.unpack_step(refused)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn('holds tooling/elsewhere.py, which is not in', done.stderr)
        self.assertRegex(done.stdout, r'::error::The cached SDK \(bevy-scene-sdk-Linux-X64-c{64}\) is not the one')
        # and one of other sources
        clean()
        self.write(build.sdk.SDK + '/Makefile', 'edited')
        done = self.unpack_step(archive)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn('Makefile changed since the last finished build', done.stdout)
        self.assertIn('::error::The cached SDK', done.stdout)

    def test_every_build_script_starts_a_command_through_one_lookup(self):
        # build-web.py's run is the helper's, in the Explorer's source folder unless told otherwise
        with patch.object(build.sdk, 'run') as started:
            build.run('pnpm', 'install', env={'A': 'b'})
            build.run('cargo', 'build', cwd=self.root)
        self.assertEqual([(call.args, call.kwargs) for call in started.call_args_list],
                         [(('pnpm', 'install'), {'cwd': build.SOURCE, 'env': {'A': 'b'}}),
                          (('cargo', 'build'), {'cwd': self.root, 'env': None})])
        # Windows starts a .cmd or .exe only by its full path, found on the PATH the command runs with, and
        # its bash is Git for Windows' own; elsewhere the name is enough
        self.assertEqual(build.sdk.program('make', {'PATH': str(self.tools)}), 'make')
        with patch.object(build.sdk, 'WINDOWS', True), patch.object(build.sdk, 'git_bash', return_value='C:/Git/bin/bash.exe'):
            self.assertEqual(build.sdk.program('make', {'PATH': str(self.tools)}), str(self.tools / 'make'))
            self.assertEqual(build.sdk.program('make'), str(self.tools / 'make'))
            self.assertEqual(build.sdk.program('bash', {'PATH': str(self.tools)}), 'C:/Git/bin/bash.exe')
            self.assertEqual(build.sdk.program('no-such-tool', {'PATH': str(self.tools)}), 'no-such-tool')


class SceneBuilderTests(unittest.TestCase):
    """The bridge scene and the movement scene link the SDK of this repository: whatever installs, bundles or
    exports one of them has that SDK installed and built first."""
    # A command that runs a scene's bundle or export, asks the bridge scene's workspace for library/hashing, or
    # installs in a scene's folder.
    BUILDS = re.compile('|'.join((
        r'''run['",\s]+(?:bundle:native|bundle|export-native|export-web|export-static)\b''',
        r'''--filter["', ]+@dcl/hashing''',
        r'''(?:bridge-scene|movement-scene)\S*['"]?[^#\n]*[\s'"]install\b''',
        r'''working-directory: .*(?:bridge-scene|movement-scene)''')))
    # Each file with such a command, and the words by which it has the SDK installed and built.
    BUILDERS = {
        '.github/workflows/bevy-explorer-ci.yml': 'uses: ./.github/actions/bevy-explorer-scene-sdk',
        '.github/workflows/bevy-explorer-desktop.yml': 'python ../../../apps/bevy-explorer/scene-sdk.py',
        'apps/bevy-explorer/build-web.py': 'sdk.ensure(env, root=ROOT)',
        'rendering/bevy-explorer/source/justfile': 'just _scene-sdk',
        'rendering/bevy-explorer/source/local-harness/mesh-sharing-bench/bench.rs': 'apps/bevy-explorer/scene-sdk.py',
    }
    # Files that name such a command and start none: the scripts themselves, and the engine's words for them.
    NAMES = {artifact.SOURCE + name for name in (
        'react-web/package.json', 'react-web/bridge-scene/package.json', 'react-web/bridge-scene/.gitignore',
        'src/main.rs', 'src/react_hud_cef.rs')}
    # Prose, tests and the trees with scenes and commands of their own.
    ELSEWHERE = (':!*.md', ':!tooling/tests', ':!' + artifact.SOURCE + 'react-web/src',
                 ':!rendering/bevy-explorer/patches', ':!library/js-sdk-toolchain', ':!apps/dcl-scene-cli',
                 ':!apps/creator-hub')

    def test_every_file_that_builds_a_scene_has_the_sdk_built(self):
        listed = subprocess.run(['git', 'ls-files', '-z', '--', '.', *self.ELSEWHERE], cwd=REPO, capture_output=True,
                                text=True, check=True).stdout
        found = set()
        for name in filter(None, listed.split('\0')):
            try:
                text = (REPO / name).read_text()
            except (OSError, UnicodeDecodeError):
                continue
            if self.BUILDS.search(text):
                found.add(name)
        self.assertEqual(found - self.NAMES, set(self.BUILDERS))
        for name, words in self.BUILDERS.items():
            with self.subTest(file=name):
                self.assertIn(words, (REPO / name).read_text())


if __name__ == '__main__':
    unittest.main()
