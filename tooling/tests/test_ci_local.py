"""The local hooks select the same workflows GitHub would for a change."""
import importlib.util
import errno
import io
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
from types import SimpleNamespace
from pathlib import Path
import re
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('ci_local', Path(__file__).parents[1] / 'ci-local.py')
ci = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ci)

WINDOWS_WORKFLOW = '.github/workflows/dcl-scene-cli-windows.yml'
WINDOWS_BUILD = '.github/actions/dcl-scene-cli-windows-build'
# What the import table of dcl-scene-cli.exe names when it is built with the static C runtime.
STATIC_IMPORTS = ['KERNEL32.dll', 'ntdll.dll', 'bcryptprimitives.dll', 'WS2_32.dll',
                  'api-ms-win-core-synch-l1-2-0.dll', 'IPHLPAPI.DLL', 'CRYPT32.dll', 'USERENV.dll']
# Libraries the check refuses: the Visual C++ runtime and the Universal CRT, which an executable with the
# static runtime does not import, a module that is no .dll, and names made to look like an allowed one.
REFUSED_IMPORTS = ['VCRUNTIME140.dll', 'VCRUNTIME140_1.dll', 'MSVCP140.dll', 'api-ms-win-crt-convert-l1-1-0.dll',
                   'api-ms-win-crt-utility-l1-1-0.dll', 'vcomp140.dll', 'concrt140.dll', 'msvcp140_atomic_wait.dll',
                   'vccorlib140.dll', 'ucrtbase.dll', 'some-new-library.dll', 'WINSPOOL.DRV', 'helper.exe',
                   'api-ms-win-core-synch-l1-2-0.dll.evil.dll']


def dumpbin_output(names, delayed=()):
    """What `dumpbin /dependents` prints for an executable that imports `names`, and `delayed` on first use."""
    lines = ['Microsoft (R) COFF/PE Dumper Version 14.44.35207.1', 'Copyright (C) Microsoft Corporation.  All rights reserved.',
             '', '', 'Dump of file services\\catalyst\\target\\release\\dcl-scene-cli.exe', '', 'File Type: EXECUTABLE IMAGE', '',
             '  Image has the following dependencies:', '', *(f'    {name}' for name in names), '']
    if delayed:
        lines += ['  Image has the following delay load dependencies:', '', *(f'    {name}' for name in delayed), '']
    lines += ['  Summary', '', '       1D000 .data', '      2E3000 .pdata', '      B9A000 .rdata', '       6C000 .reloc',
              '     2A51000 .text', '']
    return '\r\n'.join(lines)


class CiLocalTest(unittest.TestCase):
    def setUp(self):
        # Standalone runs must inspect this checkout, not a stale hook worktree.
        tree = patch.object(ci, 'TREE', ci.ROOT)
        tree.start()
        self.addCleanup(tree.stop)

    def test_reads_pull_request_path_filters(self):
        # Development runs on every pull request (its CI gate always reports); what it tests is its push.paths.
        self.assertIsNone(ci.workflow_paths('development.yml'))
        self.assertIn('services/catalyst/**', ci.workflow_paths('development.yml', event='push'))
        self.assertIn('tooling/image-*', ci.workflow_paths('apis-sites-images.yml'))
        self.assertIsNone(ci.workflow_paths('structure.yml'))

    def test_globs_follow_github_semantics(self):
        self.assertTrue(ci.glob_regex('services/catalyst/**').match('services/catalyst/db/src/lib.rs'))
        self.assertTrue(ci.glob_regex('tooling/dev*').match('tooling/dev-smoke.sh'))
        self.assertFalse(ci.glob_regex('tooling/dev*').match('tooling/dev/x.sh'))
        self.assertFalse(ci.glob_regex('flake.*').match('apps/flake.nix'))

    def test_selects_triggered_workflows(self):
        self.assertTrue(ci.triggered('development.yml', {'schemas/001.sql'}, event='push'))
        self.assertFalse(ci.triggered('development.yml', {'docs/README.md'}, event='push'))
        self.assertTrue(ci.triggered('apis-sites-images.yml', {'tooling/image-smoke.py'}))
        self.assertTrue(ci.triggered('structure.yml', {'docs/README.md'}))
        for hook, names in ((ci.pre_commit_steps, ['ownership catalogue', 'module layers', 'workflow tests']),
                            (ci.pre_push_steps, ['ownership catalogue', 'module layers', 'migration steps',
                                                 'workflow tests'])):
            for changed in ({'docs/README.md'}, {'.github/workflows/ui-library.yml'}):
                with self.subTest(hook=hook.__name__, changed=changed):
                    self.assertEqual([s.name for s in hook(changed)], names)

    def test_a_step_that_checked_nothing_passes_and_is_not_cached(self):
        self.assertIn(f'--unchecked-exit {ci.MIGRATION_STEPS.unchecked}', ci.MIGRATION_STEPS.command)
        with tempfile.TemporaryDirectory() as folder, patch.object(ci, 'STATE', Path(folder)), \
                patch.object(ci, 'TREE', Path(folder)), patch.object(ci, 'git', return_value='tree'), \
                patch.object(ci, 'nix_env', return_value=None), patch('sys.stdout', io.StringIO()):
            stamps = Path(folder) / 'passed' / 'tree'
            unchecked = ci.Step('unchecked', 'exit 75', tools=(), unchecked=75)
            self.assertTrue(ci.run_steps('test', 'HEAD', [unchecked]))
            self.assertFalse(stamps.exists(), 'a pass that checked nothing is not cached')
            self.assertTrue(ci.run_steps('test', 'HEAD', [ci.Step('checked', 'exit 0', tools=(), unchecked=75)]))
            self.assertEqual(len(list(stamps.iterdir())), 1)
            self.assertFalse(ci.run_steps('test', 'HEAD', [ci.Step('failing', 'exit 1', tools=(), unchecked=75)]))

    def test_clippy_runs_from_the_catalyst_folder_and_lints_scene_cli_only_changes(self):
        steps = {s.name: s.command for s in ci.pre_push_steps({'services/catalyst/src/lib.rs'})}
        prefix = f'cd services/catalyst && {ci.CATALYST_V8} && cargo clippy --locked '
        self.assertTrue(steps['catalyst clippy'].startswith(prefix + '--workspace '))
        self.assertEqual(steps['catalyst clippy (ts)'], prefix +
                         '--workspace --all-targets --features catalyst/ts -- -D warnings')
        self.assertNotIn('scene cli clippy', steps)
        names = list(steps)
        self.assertEqual(names.index('unused dependencies'), names.index('catalyst clippy (ts)') + 1)
        self.assertEqual(steps['unused dependencies'], 'nix build --inputs-from . nixpkgs#cargo-machete -o '
                         '.cache/cargo-machete && .cache/cargo-machete/bin/cargo-machete services/catalyst '
                         'library/dcl-* apps/dcl-scene-cli')
        steps = {s.name: s.command for s in ci.pre_push_steps({'apps/dcl-scene-cli/src/main.rs'})}
        self.assertNotIn('catalyst clippy', steps)
        self.assertNotIn('catalyst clippy (ts)', steps)
        self.assertEqual(steps['scene cli clippy'],
                         'cd services/catalyst && cargo clippy --locked -p dcl-scene-cli --all-targets -- -D warnings')
        self.assertEqual(steps['scene cli unused dependencies'], 'nix build --inputs-from . nixpkgs#cargo-machete -o '
                         '.cache/cargo-machete && .cache/cargo-machete/bin/cargo-machete apps/dcl-scene-cli')
        self.assertIn('.cache/cargo-machete/bin/cargo-machete apps/dcl-scene-cli\n',
                      (ci.ROOT / '.github/workflows/sdk.yml').read_text())

    def test_the_scene_cli_workflow_runs_the_tests_on_node_24_for_a_pull_request(self):
        # No other job runs them: the Makefile's NODE_CRATES leaves the crate out of the Rust tests.
        workflow = (ci.ROOT / '.github/workflows/dcl-scene-cli.yml').read_text()
        build = workflow.split('\n  build:\n', 1)[1].split('\n  test:\n', 1)[0]
        job = workflow.split('\n  test:\n', 1)[1]
        test = 'cargo test --manifest-path services/catalyst/Cargo.toml --locked -p dcl-scene-cli\n'
        self.assertNotIn(test, build)
        # the executable of a pull request is built and started; nothing downloads it, so none is uploaded
        upload = build.split('actions/upload-artifact@', 1)[1]
        self.assertIn("\n        if: github.event_name != 'pull_request'\n", upload)
        self.assertEqual(workflow.count(test), 1)
        self.assertLess(job.index('node-version: 24.16.0'), job.index(test))
        # a push to main builds the executable and does not wait for the tests: the job runs for a pull
        # request alone, with a time limit of its own, on what the clippy job of sdk.yml cached
        self.assertIn("\n    if: github.event_name == 'pull_request'\n", job)
        self.assertIn('\n    timeout-minutes: 90\n', job)
        self.assertIn('save-if: false\n', job)
        target = 'CARGO_TARGET_DIR: ${{ github.workspace }}/services/catalyst/target-clippy\n'
        sdk = (ci.ROOT / '.github/workflows/sdk.yml').read_text()
        self.assertEqual([sdk.count(target), job.count(target)], [1, 1])
        self.assertNotIn('needs:', job)
        # the SDK's workflow, which publishes the preview packages, has no such job
        self.assertNotIn(test, sdk)
        self.assertIn('--exclude dcl-scene-cli ', ci.NODE_CRATES)

    def test_a_change_to_the_scene_cli_builds_it_for_windows_and_reads_its_imports(self):
        # The executable must start on a Windows without the Visual C++ runtime. The job that says so runs for
        # a pull request and a push that change what the CLI is built from: no label, no GPU runner, and a
        # workflow of its own, so the Linux artifact of main does not wait for the Windows build.
        workflow = (ci.ROOT / WINDOWS_WORKFLOW).read_text()
        linux = (ci.ROOT / '.github/workflows/dcl-scene-cli.yml').read_text()
        self.assertIn('\nname: dcl-scene-cli / Windows\n', workflow)
        runners = re.findall(r'\n    runs-on: (.*)\n', linux)
        self.assertTrue(runners)
        self.assertEqual([runner for runner in runners if 'windows' in runner.lower()], [])
        group = re.compile(r'\nconcurrency:\n  group: (\S+)-\$\{\{ github\.ref \}\}\n')
        self.assertNotEqual(group.search(workflow).group(1), group.search(linux).group(1))
        job = workflow.split('\n  windows:\n', 1)[1]
        self.assertRegex(job, r"\n    runs-on: .*'windows-2025'")
        self.assertNotIn('\n    if:', job)
        self.assertNotIn('needs:', job)
        build = job.index(f'\n      - uses: ./{WINDOWS_BUILD}\n')
        check = job.index('/dependents services/catalyst/target/release/dcl-scene-cli.exe')
        self.assertLess(build, check)
        self.assertIn('\n        shell: powershell\n', job)
        # the flag is the root config's, for the Microsoft toolchain alone
        config = tomllib.loads((ci.ROOT / '.cargo/config.toml').read_text())
        table = config['target']['cfg(all(windows, target_env = "msvc"))']
        self.assertEqual(table['rustflags'], ['-C', 'target-feature=+crt-static'])
        # a change to the CLI, to the root config or to the build's action starts this workflow, for a pull
        # request and for main; beside its own two files, it starts on what the Linux workflow builds from
        own = {WINDOWS_WORKFLOW, f'{WINDOWS_BUILD}/**'}
        for event in ('pull_request', 'push'):
            paths = set(ci.workflow_paths('dcl-scene-cli-windows.yml', event=event, source=ci.ROOT))
            self.assertLessEqual({'apps/dcl-scene-cli/**', '.cargo/**', 'services/catalyst/Cargo.lock',
                                  'apps/bevy-explorer/prepare-native-cache.py'} | own, paths)
            built_from = set(ci.workflow_paths('dcl-scene-cli.yml', event='push', source=ci.ROOT))
            self.assertEqual(paths - own, built_from - {'.github/workflows/dcl-scene-cli.yml'})

    def test_the_scene_cli_workflows_start_on_paths_that_are_in_the_tree(self):
        # A filter that names a folder the tree no longer has starts nothing and reads as if it did.
        for name in ('dcl-scene-cli.yml', 'dcl-scene-cli-windows.yml'):
            for event in ('pull_request', 'push'):
                for path in ci.workflow_paths(name, event=event, source=ci.ROOT):
                    fixed = path.lstrip('!').split('*', 1)[0]
                    with self.subTest(workflow=name, event=event, path=path):
                        self.assertTrue((ci.ROOT / fixed).exists(), f'{fixed} is not in the tree')
                # each runs the script that prepares the toolchain for the cache
                paths = ci.workflow_paths(name, event=event, source=ci.ROOT)
                self.assertIn('apps/bevy-explorer/prepare-native-cache.py', paths)

    def test_the_two_windows_jobs_build_the_scene_cli_with_one_action(self):
        # The job of dcl-scene-cli / Windows and the Windows job of Bevy Explorer / E2E build the same
        # executable. The toolchain, the cache key and the build are one action's, so neither job keeps a
        # copy of them; what differs is which run saves the cache.
        action = (ci.ROOT / WINDOWS_BUILD / 'action.yml').read_text()
        self.assertIn('\n  using: composite\n', action)
        self.assertIn('toolchain: 1.99.1\n', action)
        # rust-cache hashes only the configs below a workspace: the key names the root config's hash
        self.assertEqual(action.count("\n        shared-key: scene-cli-windows-${{ hashFiles('.cargo/config.toml') }}\n"), 1)
        self.assertNotIn('\n        key: ', action)
        self.assertIn("\n        save-if: ${{ inputs.save-cache == 'true' }}\n", action)
        self.assertIn('\n      run: python apps/bevy-explorer/prepare-native-cache.py\n', action)
        self.assertIn('\n      working-directory: services/catalyst\n', action)
        self.assertIn('\n      run: cargo build --release --locked -p dcl-scene-cli\n', action)
        # a step of a composite action names its shell, and each cargo call takes the minimal toolchain
        steps = action.count('\n      run: ')
        self.assertEqual(steps, 2)
        self.assertEqual(action.count('\n      shell: pwsh\n'), steps)
        self.assertEqual(action.count('\n        RUSTUP_TOOLCHAIN: 1.99.1\n'), steps)
        windows = (ci.ROOT / WINDOWS_WORKFLOW).read_text().split('\n  windows:\n', 1)[1]
        e2e = (ci.ROOT / '.github/workflows/bevy-explorer-e2e.yml').read_text()
        e2e_job = e2e.split('\n  scene-cli:\n', 1)[1].split('\n  scenarios:\n', 1)[0]
        saves = {
            'dcl-scene-cli-windows.yml': "${{ github.ref == 'refs/heads/main' && github.run_attempt == '1' }}",
            'bevy-explorer-e2e.yml': "${{ needs.inputs.outputs.pr == '' && github.run_attempt == '1' && "
                                     "(github.event_name == 'schedule' || needs.inputs.outputs.sha == github.sha) }}",
        }
        minutes = re.compile(r'\n    timeout-minutes: (\d+)\n')
        for name, text in (('dcl-scene-cli-windows.yml', windows), ('bevy-explorer-e2e.yml', e2e_job)):
            with self.subTest(workflow=name):
                used = f'\n      - uses: ./{WINDOWS_BUILD}\n        with:\n          save-cache: {saves[name]}\n'
                self.assertEqual(text.count(used), 1)
                self.assertLess(text.index('actions/checkout@'), text.index(used))
                for kept in ('Swatinem/rust-cache', 'dtolnay/rust-toolchain', 'cargo build', 'shared-key'):
                    self.assertNotIn(kept, text)
                self.assertGreaterEqual(int(minutes.search(text).group(1)), 75)
        # a change to the action starts the end-to-end workflow's pull request run too
        self.assertIn(f'{WINDOWS_BUILD}/**', ci.workflow_paths('bevy-explorer-e2e.yml', source=ci.ROOT))

    def imports_step(self):
        """The text the job runs to read the executable's import table."""
        workflow = (ci.ROOT / WINDOWS_WORKFLOW).read_text()
        step = workflow.split('\n      - name: Check the executable needs no Visual C++ runtime\n', 1)[1]
        self.assertTrue(step.startswith('        shell: powershell\n        run: |\n'))
        lines = step.split('        run: |\n', 1)[1].split('\n      - ', 1)[0].splitlines()
        self.assertTrue(all(line.startswith(' ' * 10) for line in lines if line))
        return '\n'.join(line[10:] for line in lines) + '\n'

    def test_the_import_check_reads_every_name_dumpbin_lists_and_refuses_what_is_not_allowed(self):
        step = self.imports_step()
        # The names are the lines between the heading of dumpbin's list and its summary, whatever their
        # extension: the step's own two marks, on the samples (PowerShell's -match and -eq ignore case).
        (heading,) = re.findall(r"if \(\$name -match '([^']+)'\) \{ \$listing = \$true; continue \}", step)
        (end,) = re.findall(r"if \(\$name -eq '([^']+)'\) \{ break \}", step)
        self.assertIn('if ($listing -and $name) { $libraries += $name }', step)

        def listed(output):
            names, listing = [], False
            for line in output.splitlines():
                name = line.strip()
                if re.search(heading, name, re.IGNORECASE):
                    listing = True
                    continue
                if name.lower() == end.lower():
                    break
                if listing and name:
                    names.append(name)
            return names

        self.assertEqual(listed(dumpbin_output(STATIC_IMPORTS)), STATIC_IMPORTS)
        self.assertEqual(listed(dumpbin_output(STATIC_IMPORTS, delayed=['WINSPOOL.DRV'])),
                         STATIC_IMPORTS + ['WINSPOOL.DRV'])
        self.assertEqual(listed(dumpbin_output([])), [])
        self.assertEqual(listed('Microsoft (R) COFF/PE Dumper\n\nDump of file a.exe\n\n    KERNEL32.dll\n'), [])
        # The step's own list and pattern, on what dumpbin listed for the executable built with the static
        # runtime and on libraries a clean Windows does not have (PowerShell's -notcontains and -notmatch
        # ignore case). Anything outside the list is refused, whatever its name.
        (allowed,) = re.findall(r"\$allowed = '([^']+)'\.Split\(' '\)", step)
        (pattern,) = re.findall(r"\(\$allowed -notcontains \$_\) -and \(\$_ -notmatch '([^']+)'\)", step)
        allowed, core = allowed.lower().split(' '), re.compile(pattern, re.IGNORECASE)
        refused = lambda name: name.lower() not in allowed and not core.search(name)
        self.assertEqual([name for name in STATIC_IMPORTS if refused(name)], [])
        self.assertEqual(allowed[:7], [name.lower() for name in STATIC_IMPORTS if not name.startswith('api-')])
        self.assertEqual([name for name in REFUSED_IMPORTS if not refused(name)], [])
        self.assertIn('$other = $libraries | Where-Object {', step)
        # Fail closed: no dumpbin, a dumpbin that fails and a listing with no name each stop the job.
        self.assertIn("if (-not $dumpbin) { throw 'dumpbin.exe was not found in the Visual Studio installation' }\n", step)
        self.assertIn('if ($LASTEXITCODE -ne 0) { throw "dumpbin exited with $LASTEXITCODE" }\n', step)
        self.assertIn("if (-not $libraries) { throw 'dumpbin listed no imported library: the check read nothing' }\n", step)
        self.assertIn('if ($other) { throw "dcl-scene-cli.exe imports $($other -join \', \'), outside the list', step)
        for throw in ('-not $dumpbin', '$LASTEXITCODE -ne 0', '-not $libraries'):
            self.assertLess(step.index(f'if ({throw})'), step.index('if ($other)'))

    @unittest.skipUnless(shutil.which('pwsh'), 'needs PowerShell (pwsh) on the PATH')
    def test_the_import_check_as_powershell_runs_it(self):
        # The step's text itself, run by PowerShell as the runner does, with a Visual Studio folder that
        # holds a vswhere and a dumpbin of the test's own: what dumpbin prints and how it exits is the case.
        step = self.imports_step()
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            studio = folder / 'vs'
            vswhere = folder / 'pf/Microsoft Visual Studio/Installer/vswhere.exe'
            dumpbin = studio / 'VC/Tools/MSVC/14.44.35207/bin/Hostx64/x64/dumpbin.exe'
            for tool, text in ((vswhere, f'#!/bin/sh\necho {studio}\n'),
                               (dumpbin, '#!/bin/sh\ncat "$DUMPBIN_PRINTS"\nexit "$DUMPBIN_EXITS"\n')):
                tool.parent.mkdir(parents=True)
                tool.write_text(text)
                tool.chmod(0o755)
            script = folder / 'step.ps1'
            script.write_text("$ErrorActionPreference = 'stop'\n" + step
                              + 'if ((Test-Path -LiteralPath variable:\\LASTEXITCODE)) { exit $LASTEXITCODE }\n')
            printed = folder / 'printed.txt'

            def run(output, exits=0, with_dumpbin=True):
                printed.write_text(output)
                if not with_dumpbin:
                    dumpbin.rename(dumpbin.with_suffix('.hidden'))
                env = {**os.environ, 'ProgramFiles(x86)': str(folder / 'pf'), 'DUMPBIN_PRINTS': str(printed),
                       'DUMPBIN_EXITS': str(exits), 'NO_COLOR': '1'}
                done = subprocess.run(['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', f". '{script}'"],
                                      cwd=folder, env=env, capture_output=True, text=True, timeout=300)
                # PowerShell breaks the line of an error to the width of its window, with a bar before the rest.
                return done.returncode, ' '.join((done.stdout + done.stderr).replace('\n     | ', ' ').split())

            code, said = run(dumpbin_output(STATIC_IMPORTS))
            self.assertEqual(code, 0, said)
            self.assertIn('imports: ' + ', '.join(sorted(set(STATIC_IMPORTS), key=str.lower)), said)
            for name in REFUSED_IMPORTS:
                with self.subTest(refused=name):
                    code, said = run(dumpbin_output(STATIC_IMPORTS + [name]))
                    self.assertNotEqual(code, 0, said)
                    self.assertIn(f'dcl-scene-cli.exe imports {name}, outside the list', said)
            # a library that is loaded on first use is an import too
            code, said = run(dumpbin_output(STATIC_IMPORTS, delayed=['WINSPOOL.DRV']))
            self.assertNotEqual(code, 0, said)
            self.assertIn('dcl-scene-cli.exe imports WINSPOOL.DRV, outside the list', said)
            for output in (dumpbin_output([]), 'Dump of file a.exe\n\n    KERNEL32.dll\n', ''):
                code, said = run(output)
                self.assertNotEqual(code, 0, said)
                self.assertIn('dumpbin listed no imported library: the check read nothing', said)
            code, said = run(dumpbin_output(STATIC_IMPORTS), exits=3)
            self.assertNotEqual(code, 0, said)
            self.assertIn('dumpbin exited with 3', said)
            code, said = run(dumpbin_output(STATIC_IMPORTS), with_dumpbin=False)
            self.assertNotEqual(code, 0, said)
            self.assertIn('dumpbin.exe was not found in the Visual Studio installation', said)

    def test_the_scene_cli_tests_have_a_local_step_wherever_the_workflow_runs_them(self):
        for changed in ({'apps/dcl-scene-cli/src/main.rs'}, {'library/dcl-auth/src/lib.rs'},
                        {'library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7/clean/expected.json'},
                        {'services/catalyst/Cargo.lock'}):
            with self.subTest(changed=changed):
                (step,) = [s for s in ci.pre_push_steps(changed) if s.name == ci.SCENE_CLI_TESTS]
                self.assertIn('node on PATH; CI runs 24.16.0', step.name)
                self.assertEqual(step.command, 'cd services/catalyst && cargo test --locked -p dcl-scene-cli')
                self.assertEqual(step.tools, ('cargo', 'node'))
        for changed in ({'services/catalyst/src/lib.rs'}, {'library/js-sdk-toolchain/Makefile'}):
            self.assertNotIn(ci.SCENE_CLI_TESTS, [s.name for s in ci.pre_push_steps(changed)])

    def test_a_pull_request_to_what_the_scene_cli_is_built_from_starts_its_own_workflow_alone(self):
        # The SDK's workflow publishes the preview packages of a pull request: a change to the Cargo
        # lockfile or to a crate the CLI is built from does not start it. The CLI's own workflow runs for
        # everything a push to main builds the CLI from, and for what its tests read beside that.
        sdk = ci.workflow_paths('sdk.yml', source=ci.ROOT)
        own = ci.workflow_paths('dcl-scene-cli.yml', source=ci.ROOT)
        built_from = ci.workflow_paths('dcl-scene-cli.yml', 'push', source=ci.ROOT)
        self.assertIn('library/dcl-auth/**', built_from)
        self.assertIn('.cargo/**', built_from)
        self.assertEqual([path for path in built_from if path not in own], [])
        read_by_tests = ['library/dcl-preview-tunnel/**', 'apps/creator-hub/packages/asset-packs/packs/**',
                         'library/js-sdk-toolchain/test/fixtures/tsconfig-typescript-7/**']
        self.assertEqual(sorted(path for path in own if path not in built_from), sorted(read_by_tests))
        for changed in ('services/catalyst/Cargo.lock', 'services/catalyst/Cargo.toml', '.cargo/config.toml',
                        'library/dcl-auth/src/lib.rs', 'library/dcl-preview-tunnel/src/lib.rs',
                        'apps/creator-hub/packages/asset-packs/packs/pack/assets/a/data.json'):
            with self.subTest(changed=changed):
                self.assertEqual(ci.matching_paths([changed], own), [changed])
                self.assertEqual(ci.matching_paths([changed], sdk), [])
        # a change to the SDK alone starts the SDK's workflow, and the CLI's only through the shared cases
        changed = 'library/js-sdk-toolchain/packages/@dcl/sdk-commands/src/logic/tsconfig.ts'
        self.assertEqual([ci.matching_paths([changed], sdk), ci.matching_paths([changed], own)], [[changed], []])

    def test_documentation_is_excluded_from_development_and_image_inputs(self):
        docs = {'DATABASE.md', 'services/catalyst/docs/events.md',
                'services/catalyst/docs/example.json', 'library/example/README.md',
                'rendering/bevy-explorer/docs/example.json'}
        for workflow in ('development.yml', 'apis-sites-images.yml'):
            with self.subTest(workflow=workflow):
                self.assertFalse(ci.triggered(workflow, docs, event='push'))
                self.assertTrue(ci.triggered(workflow, docs | {'services/catalyst/src/lib.rs'}, event='push'))

    def test_negative_globs_match_root_files_and_allow_later_inclusions(self):
        self.assertTrue(ci.glob_regex('**/*.md').match('README.md'))
        self.assertTrue(ci.glob_regex('**/docs/**').match('docs/example.json'))
        with patch.object(ci, 'workflow_paths', return_value=['**', '!**/*.md', 'keep.md']):
            self.assertFalse(ci.triggered('example.yml', {'README.md'}))
            self.assertTrue(ci.triggered('example.yml', {'keep.md'}))

    def test_documentation_patterns_match_development_workflow(self):
        paths = ci.workflow_paths('development.yml', event='push')
        expected = ci.paths.DEVELOPMENT_DOCUMENTATION_PATHS
        self.assertEqual(tuple(paths[-len(expected):]), expected)

    def test_fixture_exceptions_stay_within_each_workflows_inputs(self):
        bevy = 'rendering/bevy-explorer/source/local-harness/benchmark/tests/fixtures/report/ok.md'
        creator = 'apps/creator-hub/tests/fixtures/example.md'
        for path in (bevy, creator, 'apps/creator-hub/tests/fixtures/example.json'):
            with self.subTest(path=path):
                self.assertFalse(ci.triggered('development.yml', [path], event='push'))
        self.assertFalse(ci.triggered('apis-sites-images.yml', [creator]))
        self.assertFalse(ci.triggered('apis-sites-images.yml', ['apps/creator-hub/tests/fixtures/example.json']))
        self.assertTrue(ci.triggered('apis-sites-images.yml', [bevy]))
        for path in ('services/catalyst/tests/fixtures/example.md',
                     'services/catalyst/db/tests/fixtures/example.md',
                     'library/example/tests/fixtures/example.md'):
            self.assertTrue(ci.triggered('development.yml', [path], event='push'))

    def test_shared_matcher_triggers_engine_images_and_scenes(self):
        for workflow in ('bevy-explorer-ci.yml', 'bevy-explorer-scenes.yml', 'apis-sites-images.yml'):
            with self.subTest(workflow=workflow):
                self.assertTrue(ci.triggered(workflow, ['tooling/ci_paths.py'], event='push'))

    def test_docs_source_embedded_data_and_published_content_select_jobs(self):
        for path in ('apps/sites/src/features/docs/DocsPage.tsx',
                     'apps/sites/src/data/lib/docs/render.ts',
                     'library/dcl-scene-authoring/docs/composite-component-schemas.json',
                     'apps/sites/content/docs/example.md', 'apps/sites/content/docs/manifest.json',
                     'services/catalyst/tests/fixtures/example.md'):
            for workflow in ('development.yml', 'apis-sites-images.yml'):
                with self.subTest(path=path, workflow=workflow):
                    self.assertTrue(ci.triggered(workflow, [path], event='push'))

    def test_shared_ui_edits_run_the_sites_unit_tests_before_commit(self):
        names = lambda changed: [step.name for step in ci.pre_commit_steps(changed)]
        for path in ('apps/sites/src/routes/root.tsx', 'library/ui/figma/src/cli.ts'):
            with self.subTest(path=path):
                self.assertIn('sites unit tests', names({path}))
                self.assertNotIn('/play web host unit tests', names({path}))
        for path in ('library/ui/apps/shop/ShopChrome.tsx', 'library/ui/apps/hud/Panel.tsx',
                     'library/ui/components/AppChrome/SiteLayout.tsx', 'library/ui/apps/sites/chrome/SitesFooter.tsx',
                     'library/ui/components/NavBar/NavMenuItem.tsx', 'library/ui/components/Button/Button.tsx',
                     'library/ui/apps/sites/shared/Carousel.tsx', 'library/ui/apps/sites/events/MyEvents.tsx',
                     'library/ui/foundations/icons/index.ts', 'library/ui/hooks/useMediaQuery.ts', 'library/ui/index.ts'):
            with self.subTest(path=path):
                self.assertIn('/play web host unit tests', names({path}))
                self.assertIn('sites unit tests', names({path}))
        self.assertNotIn('sites unit tests', names({'docs/README.md'}))

    def test_play_web_host_edits_run_its_tests_and_the_sites_tests_before_commit(self):
        names = lambda changed: [step.name for step in ci.pre_commit_steps(changed)]
        for path in ('apps/bevy-explorer/src/play/App.tsx', 'apps/bevy-explorer/src/play/pnpm-lock.yaml',
                     'library/shop/checkout/lib/api.ts', 'library/web-core/auth/shopRequest.ts',
                     'library/explorer-core/hostContract.ts', 'apps/sites/src/features/shop/market/lib/metaTx.ts',
                     'apps/sites/src/features/shop/names/reads.ts', 'apps/sites/src/features/shop/discovery/fixtures.ts'):
            with self.subTest(path=path):
                self.assertIn('/play web host unit tests', names({path}))
                self.assertIn('sites unit tests', names({path}))
        for path in ('apps/sites/src/routes/root.tsx', 'apps/bevy-explorer/e2e/specs/chat.test.ts',
                     'apps/bevy-explorer/src/playground.ts'):
            with self.subTest(path=path):
                self.assertNotIn('/play web host unit tests', names({path}))

    def test_every_library_ui_module_the_play_host_imports_selects_its_tests(self):
        root = Path(__file__).resolve().parents[2]
        # The play Vitest project excludes *.browser.test.ts; *.browser.test.tsx still runs with the unit tests.
        specifier = re.compile(r"""['"](?:@dcl/one-ui|(?:\.\./)+library/ui)(/[^'"?]*)?['"?]""")
        imported = set()
        for source in (root / 'apps/bevy-explorer/src/play').rglob('*'):
            if source.suffix not in ('.ts', '.tsx') or 'node_modules' in source.parts or source.name.endswith('.browser.test.ts'):
                continue
            for match in specifier.finditer(source.read_text(encoding='utf-8', errors='ignore')):
                sub = (match.group(1) or '').strip('/')
                imported.add(f'library/ui/{sub}' if sub else 'library/ui/index.ts')
        self.assertTrue(imported)
        uncovered = sorted(path for path in imported if not ci.touches({path}, *ci.PLAY_SOURCES))
        self.assertEqual(uncovered, [], 'add the folder to PLAY_SOURCES in tooling/ci-local.py')

    def test_engine_edits_select_the_engine_and_its_sites_consumer(self):
        changed = {'rendering/bevy-explorer/source/src/lib.rs'}
        self.assertTrue(ci.triggered('bevy-explorer-ci.yml', changed, event='push'))
        self.assertTrue(ci.triggered('apis-sites-images.yml', changed))
        self.assertFalse(ci.triggered('development.yml', changed, event='push'))

    def test_root_cargo_and_toolchain_edits_select_sites_and_its_web_producer(self):
        for path in ('.cargo/config.toml', 'rust-toolchain', 'rust-toolchain.toml'):
            with self.subTest(path=path):
                self.assertTrue(ci.triggered('apis-sites-images.yml', {path}))
                self.assertTrue(ci.triggered('bevy-explorer-ci.yml', {path}, event='push'))

    def test_cargo_only_push_and_pr_select_sites_and_its_web_producer(self):
        for workflow in ('bevy-explorer-ci.yml',):
            source = (ci.ROOT / '.github/workflows' / workflow).read_text()
            section = re.search(r'(?ms)^  push:\n(.*?)(?=^  \S|\Z)', source)
            self.assertIsNotNone(section)
            paths = [line.strip()[2:].strip('\'"') for line in
                     section.group(1).split('    paths:\n', 1)[1].splitlines()
                     if line.strip().startswith('- ')]
            self.assertIn('.cargo/**', paths)
            # Pull requests run on every change so the Explorer CI gate always reports.
            self.assertIsNone(ci.workflow_paths(workflow))

    def test_bevy_selection_changes_run_their_guards_locally_and_in_ci(self):
        for name in ('tooling/bevy-ci.py', 'tooling/tests/test_bevy_ci.py', 'tooling/tests/test_bevy_protoc.py'):
            changed = {name}
            self.assertTrue(ci.triggered('bevy-explorer-ci.yml', changed, event='push'))
            self.assertIn(ci.TOOLING_TESTS, ci.pre_push_steps(changed))

    def test_native_build_inputs_publish_headless_packages(self):
        for name in ('rendering/bevy-explorer/source/.cargo/config.toml', 'rendering/bevy-explorer/source/build.rs',
                     'rendering/bevy-explorer/source/crates/scene_runner/src/lib.rs',
                     'rendering/bevy-explorer/source/Cargo.lock', 'rendering/bevy-explorer/source/deploy/headless/launcher/install.js'):
            self.assertTrue(ci.triggered('bevy-explorer-headless.yml', {name}, event='push'), name)
        # The headless build takes each patched source by the revision that Cargo.lock names.
        for name in ('rendering/bevy-explorer/source/react-web/src/App.tsx', 'rendering/bevy-explorer/source/deploy/web/engine/boot.js',
                     'apps/bevy-explorer/Dockerfile.web', 'tooling/patched-sources.py',
                     'rendering/bevy-explorer/patches/bevy/series/0001-scene-spawner.patch'):
            self.assertFalse(ci.triggered('bevy-explorer-headless.yml', {name}, event='push'), name)

    def test_multiplayer_image_inputs_are_checked_to_evaluate(self):
        changed = {'infra/packages/multiplayer.nix'}
        self.assertTrue(ci.triggered('multiplayer-images.yml', changed))
        self.assertTrue(ci.triggered('multiplayer-images.yml', {'services/catalyst/comms/src/lib.rs'}))
        self.assertIn('multiplayer image', [step.name for step in ci.pre_push_steps(changed)])
        self.assertNotIn('multiplayer image',
                         [step.name for step in ci.pre_push_steps({'services/catalyst/comms/src/lib.rs'})])

    def test_scene_insights_image_inputs_are_checked_to_evaluate(self):
        changed = {'infra/packages/scene-insights.nix'}
        self.assertTrue(ci.triggered('scene-insights-images.yml', changed))
        self.assertTrue(ci.triggered('scene-insights-images.yml', {'services/catalyst/scene-insights/src/lib.rs'}))
        self.assertIn('scene-insights image', [step.name for step in ci.pre_push_steps(changed)])
        self.assertNotIn('scene-insights image',
                         [step.name for step in ci.pre_push_steps({'services/catalyst/comms/src/lib.rs'})])

    def test_gateway_edits_select_explorer_contract_but_not_application_images(self):
        changed = {'infra/gateway/gateway.py'}
        self.assertTrue(ci.triggered('gateway-images.yml', changed))
        self.assertFalse(ci.triggered('apis-sites-images.yml', changed))
        self.assertTrue(ci.triggered('development.yml', changed, event='push'))
        for event in ('push', 'pull_request'):
            with self.subTest(event=event):
                self.assertTrue(ci.triggered('bevy-explorer-ci.yml', changed, event=event))
        self.assertIn('gateway configuration', [step.name for step in ci.pre_commit_steps(changed)])

    def test_node_cargo_check_links_the_nix_catalyst_v8(self):
        step = next(s for s in ci.pre_commit_steps({'services/catalyst/Cargo.toml'}) if s.name == 'cargo check (node)')
        for archive, expected in (('/nix/store/v8', '/nix/store/v8\n'), ('', 'unset\n')):
            with self.subTest(archive=archive):
                env = {**os.environ, 'CATALYST_RUSTY_V8_ARCHIVE': archive}
                env.pop('RUSTY_V8_ARCHIVE', None)
                probe = step.command.split('cargo check', 1)[0].replace('cd services/catalyst &&', '')
                out = subprocess.run(['bash', '-c', f'set -e; {probe} echo "${{RUSTY_V8_ARCHIVE-unset}}"'],
                                     env=env, capture_output=True, text=True, check=True).stdout
                self.assertEqual(out, expected)

    def test_node_cargo_check_stops_when_the_catalyst_directory_is_missing(self):
        step = next(s for s in ci.pre_commit_steps({'services/catalyst/Cargo.toml'}) if s.name == 'cargo check (node)')
        command = step.command.replace('cargo check', 'echo ran', 1)
        with tempfile.TemporaryDirectory() as empty:
            result = subprocess.run(['bash', '-c', f'set -e; {command}'], cwd=empty, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('ran', result.stdout)


class HookQueueTest(unittest.TestCase):
    def test_a_legitimate_run_holding_the_lock_longer_than_120_seconds_is_queued(self):
        attempts = []
        sleeps = []
        def locking(fd, mode, length):
            attempts.append((fd, mode, length))
            if len(attempts) <= 70:
                raise OSError(errno.EACCES, 'lock held')
        module = SimpleNamespace(LK_NBLCK=1, locking=locking)
        notice = io.StringIO()
        with tempfile.TemporaryDirectory() as folder, patch.object(ci, 'STATE', Path(folder)), \
                patch.object(ci, 'WINDOWS', True), patch.dict(sys.modules, {'msvcrt': module}), \
                patch.object(ci.time, 'sleep', side_effect=sleeps.append), patch('sys.stderr', notice):
            with ci.locked():
                self.assertEqual(len(attempts), 71)
        self.assertGreater(sum(sleeps), 120)
        self.assertEqual(sleeps[:5], [.1, .2, .4, .8, 1.6])
        self.assertTrue(all(delay == 2 for delay in sleeps[5:]))
        self.assertEqual(notice.getvalue().count('Waiting for another local CI run'), 1)
        self.assertIn('Ctrl-C', notice.getvalue())

    def test_non_contention_windows_errors_fail_immediately(self):
        def locking(*args):
            raise OSError(errno.EBADF, 'invalid handle')
        module = SimpleNamespace(LK_NBLCK=1, locking=locking)
        with tempfile.TemporaryDirectory() as folder, patch.object(ci, 'STATE', Path(folder)), \
                patch.object(ci, 'WINDOWS', True), patch.dict(sys.modules, {'msvcrt': module}), \
                patch.object(ci.time, 'sleep') as sleeping:
            with self.assertRaises(OSError) as raised:
                with ci.locked():
                    self.fail('invalid handle acquired')
            self.assertEqual(raised.exception.errno, errno.EBADF)
        sleeping.assert_not_called()

    def test_a_held_lock_is_announced_on_posix(self):
        for held, expected in ((False, [6]), (True, [6, 2])):
            calls = []
            def flock(handle, mode):
                calls.append(mode)
                if held and mode & 4:
                    raise BlockingIOError
            notice = io.StringIO()
            with self.subTest(held=held), tempfile.TemporaryDirectory() as folder, \
                    patch.object(ci, 'STATE', Path(folder)), patch.object(ci, 'WINDOWS', False), \
                    patch.dict(sys.modules, {'fcntl': SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=flock)}), \
                    patch('sys.stderr', notice):
                with ci.locked():
                    self.assertEqual(calls, expected)
                self.assertEqual(notice.getvalue().count('Waiting for another local CI run'), int(held))


def stock_lfs_hook(name):
    """What git-lfs 3.x writes."""
    return ('#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { printf >&2 "\\n%s\\n\\n" "This repository is '
            "configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, "
            f"remove this hook by deleting the '{name}' file in the hooks directory (set by 'core.hookspath'; usually "
            f"'.git/hooks').\"; exit 2; }}\ngit lfs {name} \"$@\"\n")


def old_lfs_hook(name):
    """What git-lfs 2.x writes."""
    return ('#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { echo >&2 "\\nThis repository is configured for Git LFS '
            "but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by "
            f'deleting .git/hooks/{name}.\\n"; exit 2; }}\ngit lfs {name} "$@"\n')


@unittest.skipIf(os.name == 'nt', 'the hooks are POSIX shell scripts, and symlinks need extra rights on Windows')
class HookTest(unittest.TestCase):
    """install and the hook entry points, each in its own scratch repository."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        config = self.folder / 'gitconfig'
        config.write_text('[user]\n\tname = CI test\n\temail = ci@example.invalid\n[commit]\n\tgpgsign = false\n'
                          '[tag]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n')
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        for name in [name for name in os.environ if name.startswith('GIT_')] + ['CI_LOCAL_SKIP']:
            os.environ.pop(name, None)
        os.environ.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=str(config), HOME=str(self.folder),
                          XDG_CONFIG_HOME=str(self.folder), GIT_CEILING_DIRECTORIES=str(self.folder.parent))
        # The ceiling stops git searching above the temp folder, so until repo() makes one ROOT is no
        # repository and an unisolated git call fails here.
        for name, value in (('ROOT', self.folder), ('STATE', self.folder / 'state'), ('TREE', self.folder / 'state/tree')):
            patcher = patch.object(ci, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def repo(self):
        root = Path(tempfile.mkdtemp(dir=self.folder))
        ci.git('init', '-q', cwd=root)
        patcher = patch.object(ci, 'ROOT', root)
        patcher.start()
        self.addCleanup(patcher.stop)
        return root

    def hooks_path(self, root):
        return ci.git('config', '--get', 'core.hooksPath', cwd=root, check=False)

    def install(self):
        with patch('builtins.print') as printed:
            ok = ci.install()
        self.output = ' '.join(str(arg) for call in printed.call_args_list for arg in call.args)
        return ok

    def test_install_replaces_the_stock_lfs_pre_push_and_undoes_the_old_hooks_path(self):
        root = self.repo()
        hooks = root / '.git/hooks'
        for name in ('pre-push', 'post-checkout'):
            (hooks / name).write_text(stock_lfs_hook(name))
        (hooks / 'pre-commit').write_text(f'#!/bin/sh\n{ci.MARKER}\nexec python3 tooling/old-ci-local.py\n')
        for attempt in ('first', 'again', 'after the old install set .githooks again'):
            with self.subTest(attempt=attempt):
                if attempt != 'again':
                    ci.git('config', 'core.hooksPath', '.githooks', cwd=root)
                self.assertTrue(self.install())
                self.assertNotIn('runs these hooks again', self.output)
                self.assertEqual(self.hooks_path(root), '')
                for name, text in ci.HOOKS.items():
                    self.assertEqual((hooks / name).read_bytes(), text.encode())
                    self.assertTrue(os.access(hooks / name, os.X_OK))
                self.assertEqual((hooks / 'post-checkout').read_text(), stock_lfs_hook('post-checkout'))

    def test_install_from_a_linked_worktree_writes_the_shared_hooks(self):
        root = self.repo()
        ci.git('commit', '-q', '--allow-empty', '-m', 'first', cwd=root)
        ci.git('worktree', 'add', '-q', str(self.folder / 'linked'), cwd=root)
        with patch.object(ci, 'ROOT', self.folder / 'linked'):
            self.assertTrue(self.install())
        self.assertEqual((root / '.git/hooks/pre-commit').read_bytes(), ci.HOOKS['pre-commit'].encode())

    def test_install_changes_nothing_over_another_hook(self):
        for name, text in (('pre-commit', '#!/bin/sh\nnpx nano-staged\n'),
                           ('pre-commit', '#!/bin/sh\n./lint.sh && exec python3 tooling/ci-local.py pre-commit\n'),
                           ('pre-push', '#!/bin/sh\n./check.sh\ngit lfs pre-push "$@"\n'),
                           ('pre-push', '#!/bin/sh\ncommand -v git-lfs >/dev/null || exit 2; ./lint.sh\n'
                                        'git lfs pre-push "$@"\n'),
                           ('pre-push', '#!/bin/sh\n./lint.sh || { echo failed; exit 2; }\ngit lfs pre-push "$@"\n'),
                           ('pre-push', '#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 && ./lint.sh || { echo x; exit 2; }\n'
                                        'git lfs pre-push "$@"\n'),
                           ('pre-push', stock_lfs_hook('pre-push').replace('#!/bin/sh', '#!/usr/bin/env bash')),
                           ('pre-push', stock_lfs_hook('pre-push') + './extra.sh\n'),
                           ('pre-push', stock_lfs_hook('pre-push').replace('git lfs pre-push', './other.sh')),
                           ('pre-push', '#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { :; }; ./check.sh; { exit 2; }\n'
                                        'git lfs pre-push "$@"\n'),
                           *(('pre-push', hook('pre-push').replace('This repository', injected))
                             for hook in (stock_lfs_hook, old_lfs_hook)
                             for injected in ('$(./check.sh)', '`./check.sh`', '"; ./check.sh; echo "')),
                           ('pre-push', stock_lfs_hook('pre-push').replace('exit 2; }', 'exit 2; }; ./check.sh')),
                           *(('pre-commit', f'#!/bin/sh\n./lint.sh {separator}{ci.MARKER}\n') for separator in (' ', '\f')),
                           ('pre-commit', None)):
            with self.subTest(hook=name, text=text):
                root = self.repo()
                hooks = root / '.git/hooks'
                ci.git('config', 'core.hooksPath', '.githooks', cwd=root)
                if text is None:
                    (hooks / name).symlink_to(self.folder / 'missing')
                else:
                    (hooks / name).write_text(text)
                self.assertFalse(self.install())
                if text is None:
                    self.assertTrue((hooks / name).is_symlink())
                else:
                    self.assertEqual((hooks / name).read_text(), text)
                self.assertEqual([path.name for path in hooks.iterdir() if path.name in ci.HOOKS], [name])
                self.assertEqual(self.hooks_path(root), '.githooks')

    def test_install_refuses_a_hooks_path_it_did_not_set(self):
        extra = self.folder / 'extra.gitconfig'
        extra.write_text('[core]\n\thooksPath = .githooks\n')
        for scope, key, value in (('local', 'core.hooksPath', '.husky'),
                                  ('global', 'core.hooksPath', str(self.folder / 'elsewhere')),
                                  ('global', 'core.hooksPath', ''),
                                  ('local', 'core.hooksPath', ''),
                                  ('local', 'include.path', str(extra))):
            with self.subTest(scope=scope, key=key, value=value):
                root = self.repo()
                ci.git('config', f'--{scope}', key, value, cwd=root)
                before = self.hooks_path(root)
                self.assertFalse(self.install())
                self.assertFalse((root / '.git/hooks/pre-commit').exists())
                self.assertEqual(self.hooks_path(root), before)
                ci.git('config', f'--{scope}', '--unset', key, cwd=root)

    def test_install_refuses_a_folder_where_a_hook_goes(self):
        root = self.repo()
        (root / '.git/hooks/pre-commit').mkdir()
        self.assertFalse(self.install())
        self.assertTrue((root / '.git/hooks/pre-commit').is_dir())
        self.assertFalse((root / '.git/hooks/pre-push').exists())

    def test_install_reads_the_hooks_path_of_every_worktree_still_on_disk(self):
        root = self.repo()
        ci.git('commit', '-q', '--allow-empty', '-m', 'first', cwd=root)
        linked, gone, orphan = self.folder / 'linked', self.folder / 'gone', self.folder / 'orphan'
        for tree in (linked, gone, orphan):
            ci.git('worktree', 'add', '-q', str(tree), cwd=root)
        shutil.rmtree(gone)
        (orphan / '.git').unlink()
        ci.git('config', 'core.hooksPath', '.githooks', cwd=root)
        ci.git('config', 'core.repositoryFormatVersion', '1', cwd=root)
        ci.git('config', 'extensions.worktreeConfig', 'true', cwd=root)
        ci.git('config', '--worktree', 'core.hooksPath', '.husky', cwd=linked)
        self.assertFalse(self.install())
        self.assertIn("'.husky'", self.output)
        self.assertFalse((root / '.git/hooks/pre-commit').exists())
        ci.git('config', '--worktree', '--unset', 'core.hooksPath', cwd=linked)
        self.assertTrue(self.install())
        self.assertEqual(self.hooks_path(root), '')

    def test_install_needs_a_python3_that_runs(self):
        run = subprocess.run
        for failure in (subprocess.CompletedProcess(['python3'], 9009), FileNotFoundError('python3')):
            def fake(command, *args, **kwargs):
                if command[0] != 'python3':
                    return run(command, *args, **kwargs)
                if isinstance(failure, OSError):
                    raise failure
                return failure
            with self.subTest(failure=failure):
                root = self.repo()
                with patch('subprocess.run', side_effect=fake):
                    self.assertFalse(self.install())
                self.assertFalse((root / '.git/hooks/pre-commit').exists())

    def test_install_keeps_githooks_hooks_running_and_names_the_shared_ones_it_turns_back_on(self):
        for tree, entry in (('main', 'commit-msg'), ('linked', 'post-commit'), ('main', 'lib')):
            with self.subTest(tree=tree, entry=entry):
                root = self.repo()
                ci.git('commit', '-q', '--allow-empty', '-m', 'first', cwd=root)
                linked = Path(tempfile.mkdtemp(dir=self.folder)) / 'linked'
                ci.git('worktree', 'add', '-q', str(linked), cwd=root)
                ci.git('config', 'core.hooksPath', '.githooks', cwd=root)
                shared = root / '.git/hooks'
                for folder in (root / '.githooks', linked / '.githooks', shared):
                    folder.mkdir(exist_ok=True)
                    (folder / 'post-commit').write_text(stock_lfs_hook('post-commit'))
                    (folder / 'post-merge').write_text(old_lfs_hook('post-merge'))
                (shared / 'commit-msg.sample').write_text('#!/bin/sh\nexit 1\n')
                (shared / 'commit-msg').write_text('#!/bin/sh\n./check.sh "$1"\n')
                custom = (root if tree == 'main' else linked) / '.githooks' / entry
                if entry == 'lib':
                    custom.mkdir()
                else:
                    custom.write_text('#!/bin/sh\n./check.sh "$1"\n')
                self.assertFalse(self.install())
                self.assertIn(str(custom), self.output)
                self.assertNotIn(str(shared / 'commit-msg'), self.output)
                self.assertTrue(custom.exists())
                self.assertFalse((shared / 'pre-commit').exists())
                self.assertEqual(self.hooks_path(root), '.githooks')
                custom.rmdir() if entry == 'lib' else custom.unlink()
                self.assertTrue(self.install())
                self.assertEqual(self.hooks_path(root), '')
                self.assertIn(f'runs these hooks again: {shared / "commit-msg"}', self.output)
                for name in ('post-commit', 'post-merge', 'commit-msg.sample'):
                    self.assertNotIn(str(shared / name), self.output)

    def test_the_installed_hooks_run_ci_local_or_git_lfs_and_need_git_lfs(self):
        root = self.repo()
        (root / 'tooling').mkdir()
        for name in ('ci-local.py', 'ci_paths.py'):
            shutil.copy(Path(__file__).parents[1] / name, root / 'tooling' / name)
        self.assertTrue(self.install())
        stub, log, remote = self.folder / 'bin', self.folder / 'lfs.log', self.folder / 'remote.git'
        stub.mkdir()
        (stub / 'git-lfs').write_text('#!/bin/sh\n{ printf "[%s]" "$@"; echo; cat; } >> "$LFS_LOG"\nexit "${LFS_EXIT:-0}"\n')
        (stub / 'git-lfs').chmod(0o755)
        ci.git('init', '-q', '--bare', str(remote), cwd=root)
        ci.git('remote', 'add', 'origin', str(remote), cwd=root)
        environment = {**os.environ, 'PATH': f'{stub}{os.pathsep}{os.environ["PATH"]}', 'LFS_LOG': str(log),
                       'CI_LOCAL_SKIP': '1'}
        def git(*args, **extra):
            return subprocess.run(['git', *args], cwd=root, env={**environment, **extra}, capture_output=True, text=True)
        def pushed(old, new):
            return f'[pre-push][origin][{remote}]\nrefs/heads/main {new} refs/heads/main {old}\n'
        def refused_without_git_lfs():
            result = subprocess.run([str(root / '.git/hooks/pre-push'), 'origin', str(remote)], cwd=root, input='',
                                    env={**environment, 'PATH': str(self.folder / 'no-tools')}, capture_output=True,
                                    text=True)
            self.assertEqual(result.returncode, 2)
            self.assertIn('git-lfs is not on PATH', result.stderr)
        skipped = 'CI_LOCAL_SKIP=1, checks skipped'
        ci.git('add', 'tooling', cwd=root)
        result = git('commit', '-q', '-m', 'first')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(skipped, result.stderr)
        first = ci.git('rev-parse', 'HEAD', cwd=root)
        result = git('push', '-q', 'origin', 'main', LFS_EXIT='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(skipped, result.stderr)
        self.assertEqual(ci.git('rev-parse', '--verify', '-q', 'main', cwd=remote, check=False), '')
        result = git('push', '-q', 'origin', 'main')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(log.read_text(), pushed(ci.ZERO, first) * 2)
        refused_without_git_lfs()
        ci.git('rm', '-q', 'tooling/ci-local.py', cwd=root)
        result = git('commit', '-q', '-m', 'second')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(skipped, result.stderr)
        second = ci.git('rev-parse', 'HEAD', cwd=root)
        result = git('push', '-q', 'origin', 'main')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(skipped, result.stderr)
        self.assertEqual(log.read_text(), pushed(ci.ZERO, first) * 2 + pushed(first, second))
        self.assertEqual(ci.git('rev-parse', 'main', cwd=remote), second)
        refused_without_git_lfs()

    def pre_push(self, line, passed=True):
        uploads = []
        run = subprocess.run
        def fake(command, *args, **kwargs):
            if command[:3] == ['git', 'lfs', 'pre-push']:
                uploads.append((command[3:], kwargs.get('input')))
                return subprocess.CompletedProcess(command, 0)
            return run(command, *args, **kwargs)
        with patch('subprocess.run', side_effect=fake), \
                patch.object(ci, 'check_commit', return_value=passed) as check, \
                patch.object(ci, 'changes_for_push', return_value=set()) as self.changes, \
                patch('sys.stdin', io.StringIO(line)), patch('builtins.print'):
            ok = ci.pre_push(['origin', 'https://example.invalid/repo.git'])
        return ok, check, uploads

    def test_pre_push_checks_each_pushed_commit_once_and_uploads_only_after_the_checks_pass(self):
        root = self.repo()
        ci.git('commit', '-q', '--allow-empty', '-m', 'first', cwd=root)
        ci.git('tag', '-a', 'v1', '-m', 'v1', cwd=root)
        tag, commit = ci.git('rev-parse', 'v1', cwd=root), ci.git('rev-parse', 'v1^{commit}', cwd=root)
        self.assertNotEqual(tag, commit)
        line = (f'(delete) {ci.ZERO} refs/heads/old {commit}\nrefs/tags/v1 {tag} refs/tags/v1 {ci.ZERO}\n'
                f'refs/heads/main {commit} refs/heads/main {ci.ZERO}\n')
        ok, check, uploads = self.pre_push(line)
        self.assertTrue(ok)
        check.assert_called_once_with(commit, set(), f'pre-push {commit[:10]}')
        self.assertEqual(uploads, [(['origin', 'https://example.invalid/repo.git'], line)])
        ok, check, uploads = self.pre_push(line, passed=False)
        self.assertFalse(ok)
        self.assertEqual(uploads, [])

    def test_pre_push_compares_with_the_commit_the_remote_ref_names(self):
        root = self.repo()
        for message in ('first', 'second'):
            ci.git('commit', '-q', '--allow-empty', '-m', message, cwd=root)
        first, second = ci.git('rev-parse', 'HEAD~', 'HEAD', cwd=root).split()
        blob = ci.git('hash-object', '-w', '--stdin', cwd=root, input='blob\n')
        for name, target in (('on-commit', first), ('on-blob', blob)):
            ci.git('tag', '-a', name, '-m', name, target, cwd=root)
        for old, compared in ((ci.git('rev-parse', 'on-commit', cwd=root), first),
                              (ci.git('rev-parse', 'on-blob', cwd=root), ci.ZERO), ('f' * 40, ci.ZERO)):
            with self.subTest(compared=compared, old=old):
                self.assertTrue(self.pre_push(f'refs/tags/t {second} refs/tags/t {old}\n')[0])
                self.changes.assert_called_once_with(second, compared)

    def test_ci_local_skip_skips_the_pre_commit_checks(self):
        with patch.dict(os.environ, {'CI_LOCAL_SKIP': '1'}), patch.object(ci, 'locked') as locked, \
                patch('sys.stderr', io.StringIO()):
            self.assertTrue(ci.pre_commit())
        locked.assert_not_called()

    def test_clean_env_keeps_lfs_and_config_settings_and_drops_what_the_hooks_git_sets(self):
        hook = {'GIT_DIR': '/hook/.git', 'GIT_INDEX_FILE': '/hook/index', 'GIT_EXEC_PATH': '/hook/libexec',
                'GIT_AUTHOR_NAME': 'someone', 'GIT_EDITOR': ':'}
        with patch.dict(os.environ, {**hook, 'GIT_LFS_SKIP_SMUDGE': '1', 'GIT_CONFIG_SYSTEM': '/dev/null'}):
            env = ci.clean_env()
        self.assertEqual(env['GIT_LFS_SKIP_SMUDGE'], '1')
        self.assertEqual(env['GIT_CONFIG_SYSTEM'], '/dev/null')
        self.assertEqual(env['GIT_CONFIG_GLOBAL'], os.environ['GIT_CONFIG_GLOBAL'])
        self.assertFalse(set(hook) & set(env))


if __name__ == '__main__':
    unittest.main()
