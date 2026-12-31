"""Reuse compiled WASM only for identical engine inputs; always rebuild/test the HUD."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from hud_manifest_fixture import seal, MANIFEST

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('bevy_build', REPO / 'apps/bevy-explorer/build-web.py')
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)
artifact = build.artifact
SHA = 'a' * 40


class EngineCacheTests(unittest.TestCase):
    def test_hashing_changes_invalidate_web_artifacts_but_reuse_the_engine(self):
        path = 'library/hashing/src/index.ts'
        self.write(path, 'first hashing implementation')
        subprocess.run(['git', 'add', path], cwd=self.root, check=True)
        web_before = artifact.inputs(self.root)
        engine_before = artifact.engine_inputs(self.root)
        self.write(path, 'second hashing implementation')
        web_after = artifact.inputs(self.root)
        self.assertNotEqual(web_after, web_before)
        self.assertEqual(artifact.engine_inputs(self.root), engine_before)
        # bevy-ci.py selects no lane for markdown, so markdown is not part of the fingerprint.
        self.write('library/hashing/README.md', 'prose')
        subprocess.run(['git', 'add', 'library/hashing/README.md'], cwd=self.root, check=True)
        self.assertEqual(artifact.inputs(self.root), web_after)
        # The bridge scene's install copies Creator Hub's zip-extract: the same rules.
        folder = 'apps/creator-hub/packages/zip-extract/'
        self.write(folder + 'README.md', 'prose')
        subprocess.run(['git', 'add', folder], cwd=self.root, check=True)
        self.assertEqual(artifact.inputs(self.root), web_after)
        self.write(folder + 'index.js', 'implementation')
        subprocess.run(['git', 'add', folder], cwd=self.root, check=True)
        self.assertNotEqual(artifact.inputs(self.root), web_after)
        self.assertEqual(artifact.engine_inputs(self.root), engine_before)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.cache = self.root / '.cache/bevy-engine'
        self.source = self.root / artifact.SOURCE
        for name in (*artifact.INPUTS, 'rust-toolchain.toml', 'apps/bevy-explorer/build-headless.py',
                     artifact.SOURCE + 'src/lib.rs', artifact.SOURCE + 'Cargo.lock',
                     artifact.PROTO + 'decentraland/example.proto',
                     artifact.SOURCE + 'deploy/web/engine/gpu_cache.js',
                     artifact.SOURCE + 'deploy/web/package.json',
                     artifact.SOURCE + 'deploy/web/package-lock.json',
                     artifact.SOURCE + 'deploy/headless/launcher/package.json',
                     artifact.SOURCE + 'deploy/headless/launcher/bin/cli.js',
                     artifact.SOURCE + 'deploy/headless/build-platform-package.js',
                     artifact.HUD + 'main.tsx', artifact.SOURCE + 'react-web/bridge-scene/package.json'):
            self.write(name, 'input')
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        seal(self.root)
        subprocess.run(['git', 'add', '.'], cwd=self.root, check=True)
        self.outputs()

    def write(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value if isinstance(value, bytes) else value.encode())
        if (self.root / MANIFEST).exists():
            seal(self.root)
        return path

    def outputs(self):
        for name in artifact.ENGINE_REQUIRED:
            self.write(artifact.SOURCE + 'deploy/web/engine/' + name,
                       b'\0asm\x01\0\0\0fixture' if name.endswith('.wasm') else 'fixture')
        self.write(artifact.ENGINE_PARTS['bindings'] + '/Example.ts', 'export type Example = string;')

    def preview_outputs(self):
        for name in artifact.PREVIEW_REQUIRED:
            part, _, file = name.partition('/')
            header = b'\0asm\x01\0\0\0' if name.endswith('.wasm') else b''
            self.write(artifact.PREVIEW_PARTS[part] + '/' + file, header + name.encode())

    def symlink(self, link, target):
        try:
            link.symlink_to(target, target_is_directory=target.is_dir())
        except OSError as error:
            if getattr(error, 'winerror', None) != 1314:
                raise
            self.skipTest('Windows requires the symbolic link privilege')

    def pack(self, optimized=True):
        return artifact.pack_engine(self.cache, self.root, optimized=optimized, revision=SHA)

    def test_preview_without_compiler_lists_verifies_the_full_producer_tree(self):
        lock = artifact.PREVIEW + 'Cargo.lock'
        self.write(lock, '[[package]]\nname = "dcl_avatar_preview"\n')
        crate = artifact.SOURCE + 'crates/comms/'
        self.write(crate + 'Cargo.toml', '[package]\nname = "comms"')
        self.write(crate + 'src/lib.rs', 'original')
        subprocess.run(['git', 'add', lock, crate], cwd=self.root, check=True)
        tree = subprocess.check_output(['git', 'write-tree'], cwd=self.root, text=True).strip()
        full = artifact.input_files(self.root, tree, engine_only=True, preview=True)
        self.assertIn(crate + 'src/lib.rs', full)
        info = {'inputs': artifact.digest(json.dumps(full, sort_keys=True).encode()),
                'revision': SHA, 'optimized': True}
        self.write(crate + 'src/lib.rs', 'changed')
        self.assertEqual(artifact.verify_preview_info(info, self.root, producer=tree), info)
        with self.assertRaisesRegex(ValueError, 'inputs differ'):
            artifact.verify_preview_info({**info, 'inputs': 'bad'}, self.root, producer=tree)
        with self.assertRaisesRegex(ValueError, 'inputs differ'):
            artifact.verify_preview_info(info, self.root)

    def test_preview_keeps_full_tree_for_backend_specific_or_optional_crates(self):
        lib = artifact.PREVIEW + 'src/lib.rs'
        crate = artifact.SOURCE + 'crates/optional/'
        source = crate + 'src/lib.rs'
        self.write(artifact.PREVIEW + 'Cargo.lock',
                   '[[package]]\nname = "dcl_avatar_preview"\n[[package]]\nname = "optional"\n')
        self.write(crate + 'Cargo.toml', '[package]\nname = "optional"')
        self.write(lib, 'root')
        self.write(source, 'original')
        subprocess.run(['git', 'add', artifact.PREVIEW, artifact.SOURCE], cwd=self.root, check=True)
        full = artifact.input_files(self.root, engine_only=True, preview=True)
        for gpu in ([lib], sorted([lib, source])):
            deps = {'pkg': gpu, 'pkg-gl': [lib]}
            with self.subTest(gpu=gpu):
                self.assertEqual(artifact.input_files(self.root, engine_only=True, preview=True,
                                                      dependencies=deps), full)
        # Check missing inputs even when the lockfile would force a wider key.
        deps['pkg-gl'] = sorted([lib, 'library/extra/file.txt', 'library/extra/other.txt'])
        with self.assertRaisesRegex(ValueError, 'library/extra/file.txt.*library/extra/other.txt'):
            artifact.preview_inputs(self.root, dependencies=deps)

    def test_preview_refuses_empty_and_partially_hashed_directory_watches(self):
        lib = artifact.PREVIEW + 'src/lib.rs'
        self.write(lib, 'preview')
        self.write(artifact.PREVIEW + 'Cargo.lock', '[[package]]\nname = "dcl_avatar_preview"\n')
        self.write(artifact.PREVIEW + 'README.md', 'excluded from web inputs')
        self.write('schemas/file.sql', 'outside the web inputs')
        subprocess.run(['git', 'add', artifact.PREVIEW, 'schemas'], cwd=self.root, check=True)
        tree = subprocess.check_output(['git', 'write-tree'], cwd=self.root, text=True).strip()
        for watch, missing in [('schemas/', 'schemas/'), (artifact.PREVIEW, 'README.md')]:
            deps = {'pkg': sorted([lib, watch]), 'pkg-gl': [lib]}
            for revision in (None, tree):
                with self.subTest(watch=watch, revision=revision), self.assertRaisesRegex(ValueError, missing):
                    artifact.preview_inputs(self.root, revision, deps)

    def test_preview_dep_info_preserves_windows_paths_and_escaped_spaces(self):
        inputs = r"C:\work\preview\src\lib.rs C:\work\preview\assets\blue\ hat.png"
        self.assertEqual(artifact.cargo_dep_paths(inputs),
                         [r"C:\work\preview\src\lib.rs", r"C:\work\preview\assets\blue hat.png"])

    def test_preview_skips_generated_files_in_linked_target_but_rejects_linked_sources(self):
        preview = self.root / artifact.PREVIEW
        common = self.write(artifact.PREVIEW + 'src/lib.rs', 'shared')
        with tempfile.TemporaryDirectory() as outside:
            self.symlink(preview / 'target', Path(outside))
            module = preview / 'target/preview.wasm'
            generated = preview / 'target/generated.rs'
            generated.write_text('generated')
            dep_info = module.with_suffix('.d')
            dep_info.write_text(f'{module}: {common} {generated}\n')
            self.assertEqual(artifact.preview_dep_info(module, self.root), [artifact.PREVIEW + 'src/lib.rs'])

            for linked, destination in ((common.parent / 'linked.rs', generated),
                                        (generated.parent / 'linked.rs', common)):
                self.symlink(linked, destination)
                dep_info.write_text(f'{module}: {common} {linked}\n')
                with self.assertRaisesRegex(ValueError, 'Invalid avatar preview dependency'):
                    artifact.preview_dep_info(module, self.root)

    def test_preview_reads_each_backend_before_the_next_cargo_build(self):
        preview = self.root / artifact.PREVIEW
        module = preview / 'target/wasm32-unknown-unknown/release/dcl_avatar_preview.wasm'
        module.parent.mkdir(parents=True)
        self.write(artifact.PREVIEW + 'Cargo.toml', '[package.metadata.wasm-pack.profile.release]\nwasm-opt = []')
        common = self.write(artifact.PREVIEW + 'src/lib.rs', 'shared')
        self.write(artifact.SOURCE + 'deploy/web/engine/content_cache.js', 'shared')
        for directory in artifact.PREVIEW_PARTS.values():
            (self.root / directory).mkdir(parents=True)

        def command(*args, **kwargs):
            if args[0] == 'cargo':
                backend = 'gl' if 'webgl2' in args else 'gpu'
                asset = self.write(artifact.PREVIEW + f'src/{backend} only.rs', 'backend')
                escaped = str(asset).replace(' ', '\\ ')
                module.with_suffix('.d').write_text(f'{module}: {common} {escaped} {asset.parent}\n')

        with patch.multiple(build, ROOT=self.root, SOURCE=self.source, PREVIEW=preview, run=command):
            files = build.compile_preview(True, {})
        for part, backend in [('pkg', 'gpu'), ('pkg-gl', 'gl')]:
            self.assertEqual(files[part], [artifact.PREVIEW + path for path in
                                         ('src/', f'src/{backend} only.rs', 'src/lib.rs')])
        sibling = self.write(artifact.PREVIEW + 'data.txt', 'included')
        module.with_suffix('.d').write_text(f'{module}: {common} {common.parent}/../data.txt {sibling}\n')
        self.assertEqual(artifact.preview_dep_info(module, self.root),
                         [artifact.PREVIEW + 'data.txt', artifact.PREVIEW + 'src/lib.rs'])
        with tempfile.TemporaryDirectory(dir=self.root.parent) as outside:
            escaped = self.root / '..' / Path(outside).name
            module.with_suffix('.d').write_text(f'{module}: {common} {escaped}\n')
            with self.assertRaises(ValueError):
                artifact.preview_dep_info(module, self.root)

    def test_preview_hint_cannot_authorize_a_stale_module(self):
        crate = artifact.SOURCE + 'crates/avatar/'
        lib = artifact.PREVIEW + 'src/lib.rs'
        lock = artifact.PREVIEW + 'Cargo.lock'
        workspace = artifact.SOURCE + 'Cargo.toml'
        manifest = ('[package]\nname = "engine"\n[workspace.dependencies]\n'
                    'renderer = { package = "avatar", path = "crates/avatar" }\n')
        self.write(workspace, manifest)
        self.write(lock, '[[package]]\nname = "dcl_avatar_preview"\n[[package]]\nname = "avatar"\n')
        self.write(crate + 'Cargo.toml', '[package]\nname = "avatar"')
        watched = crate + 'src/assets/'
        shared = [lib, crate + 'src/lib.rs', crate + 'build.rs']
        for path in [*shared, watched + 'shader', crate + 'src/unused.rs', artifact.SOURCE + 'readme.md']:
            self.write(path, 'original')
        deps = {}
        for part in artifact.PREVIEW_PARTS:
            path = crate + f'src/{part}.rs'
            self.write(path, 'original')
            deps[part] = sorted([*shared, path, watched])
        subprocess.run(['git', 'add', artifact.PREVIEW, artifact.SOURCE], cwd=self.root, check=True)
        tree = subprocess.check_output(['git', 'write-tree'], cwd=self.root, text=True).strip()
        self.preview_outputs()
        cache = self.root / '.cache/avatar-preview'
        info = artifact.pack_preview(cache, self.root, revision=SHA, dependencies=deps)
        hint = self.root / 'hint.json'
        hint.write_text(json.dumps(deps))
        for path in (crate + 'src/unused.rs', artifact.SOURCE + 'readme.md', artifact.SOURCE + 'Cargo.lock'):
            self.write(path, 'irrelevant')
        self.write(workspace, manifest + 'unrelated = "2"\n[patch.crates-io]\nother = {path = "elsewhere"}\n')
        self.assertEqual(artifact.preview_lookup(self.root, hint), info['inputs'])
        # A fresh runner has only the restored cache. Reuse both modules without Cargo.
        for directory in artifact.PREVIEW_PARTS.values():
            shutil.rmtree(self.root / directory)
        with patch.object(build, 'ROOT', self.root), patch.object(build, 'compile_preview') as compile_preview:
            self.assertEqual(build.prepare_preview(False, cache, True, {}), info)
            compile_preview.assert_not_called()
        for name in artifact.PREVIEW_REQUIRED:
            self.assertEqual((self.root / artifact.PREVIEW / 'web' / name).read_bytes(), (cache / name).read_bytes())
        self.write(workspace, manifest.replace('crates/avatar', 'crates/another'))
        self.assertNotEqual(artifact.preview_lookup(self.root, hint), info['inputs'])
        self.write(workspace, manifest)
        # A source that comes into the graph changes the key even if the lookup hint is stale.
        expanded = {**deps, 'pkg': sorted([*deps['pkg'], crate + 'src/unused.rs'])}
        self.assertNotEqual(artifact.preview_inputs(self.root, dependencies=expanded), info['inputs'])
        with self.assertRaisesRegex(ValueError, 'inputs differ'):
            artifact.verify_preview_info({**info, 'dependencies': expanded}, self.root)
        for path in (*shared, watched + 'shader', crate + 'src/pkg.rs', crate + 'src/pkg-gl.rs',
                     artifact.PROTO + 'decentraland/example.proto'):
            with self.subTest(path=path):
                original = (self.root / path).read_bytes()
                self.write(path, 'changed')
                with self.assertRaisesRegex(ValueError, 'inputs differ'):
                    artifact.restore_preview(cache, self.root)
                self.write(path, original)
        self.write(watched + 'added', 'new asset')
        subprocess.run(['git', 'add', watched], cwd=self.root, check=True)
        self.assertNotEqual(artifact.preview_lookup(self.root, hint), info['inputs'])
        self.assertEqual(artifact.verify_preview_info(info, self.root, producer=tree), info)
        hint.write_text(json.dumps({'pkg': deps['pkg']}))
        self.assertEqual(artifact.preview_lookup(self.root, hint), artifact.preview_inputs(self.root))
        with self.assertRaises(ValueError):
            artifact.preview_inputs(self.root, dependencies={k: [] for k in deps})

    def test_missing_manifest_refuses_assembled_identity_without_invalidating_engine_cache(self):
        self.pack()
        engine_key = artifact.engine_inputs(self.root)
        (self.root / MANIFEST).unlink()
        with self.assertRaisesRegex(artifact.shared_inputs.ManifestError, 'Missing'):
            artifact.inputs(self.root)
        self.assertEqual(engine_key, artifact.engine_inputs(self.root))
        self.assertEqual(artifact.verify_engine(self.cache, self.root, False)['revision'], SHA)

    def test_stale_manifest_refuses_assembled_identity_until_the_fixture_is_resealed(self):
        before = (self.root / MANIFEST).read_bytes()
        engine_key = artifact.engine_inputs(self.root)
        (self.root / artifact.HUD / 'main.tsx').write_text('changed HUD without regeneration')
        with self.assertRaisesRegex(artifact.shared_inputs.ManifestError, 'Stale HUD input'):
            artifact.inputs(self.root)
        self.assertEqual(before, (self.root / MANIFEST).read_bytes())
        self.assertEqual(engine_key, artifact.engine_inputs(self.root))
        seal(self.root)
        self.assertTrue(artifact.inputs(self.root))

    def test_hud_and_bridge_edits_reuse_engine_but_compiler_inputs_invalidate_it(self):
        engine_key = artifact.engine_inputs(self.root)
        full_key = artifact.inputs(self.root)
        for path in (artifact.HUD + 'main.tsx', artifact.SOURCE + 'react-web/bridge-scene/package.json'):
            self.write(path, 'changed HUD')
        self.assertEqual(engine_key, artifact.engine_inputs(self.root))
        self.assertNotEqual(full_key, artifact.inputs(self.root))
        for path in ('rust-toolchain.toml', *artifact.INPUTS,
                     artifact.SOURCE + 'src/lib.rs', artifact.SOURCE + 'Cargo.lock',
                     artifact.PROTO + 'decentraland/example.proto',
                     artifact.SOURCE + 'deploy/web/engine/gpu_cache.js'):
            with self.subTest(path=path):
                self.write(path, 'changed compiler input')
                self.assertNotEqual(engine_key, artifact.engine_inputs(self.root))
                self.write(path, 'input')

    # The write keys are compiled in: a changed value misses the engine cache, but the Sites
    # import, which runs without the variables, still verifies the build CI made with them.
    def test_segment_write_keys_miss_the_engine_cache_but_not_the_import(self):
        with patch.dict(os.environ, {name: '' for name in artifact.BUILD_ENV}):
            cache_key = artifact.engine_cache_key(self.root)
            keys = artifact.engine_inputs(self.root), artifact.inputs(self.root)
            with patch.dict(os.environ, {'BEVY_SEGMENT_WRITE_KEY': 'key'}):
                self.assertNotEqual(cache_key, artifact.engine_cache_key(self.root))
                self.assertEqual(keys, (artifact.engine_inputs(self.root), artifact.inputs(self.root)))
                engine = self.pack()
            artifact.verify_engine_info(engine, self.root)
            with self.assertRaisesRegex(ValueError, 'build variables'):
                artifact.restore_engine(self.cache, self.root)

    def test_headless_packaging_changes_do_not_invalidate_web_artifacts(self):
        engine_key, full_key = artifact.engine_inputs(self.root), artifact.inputs(self.root)
        self.pack()
        for name in ('apps/bevy-explorer/build-headless.py',
                     artifact.SOURCE + 'deploy/headless/launcher/package.json',
                     artifact.SOURCE + 'deploy/headless/launcher/bin/cli.js',
                     artifact.SOURCE + 'deploy/headless/build-platform-package.js'):
            with self.subTest(path=name):
                self.write(name, 'changed native packaging')
                self.assertEqual(engine_key, artifact.engine_inputs(self.root))
                self.assertEqual(full_key, artifact.inputs(self.root))
                self.assertEqual(artifact.verify_engine(self.cache, self.root, False)['revision'], SHA)

    def test_web_npm_metadata_reuses_engine_but_invalidates_assembled_artifact(self):
        engine_key, full_key = artifact.engine_inputs(self.root), artifact.inputs(self.root)
        self.pack()
        for name in ('package.json', 'package-lock.json'):
            with self.subTest(path=name):
                self.write(artifact.SOURCE + 'deploy/web/' + name, 'changed npm metadata')
                self.assertEqual(engine_key, artifact.engine_inputs(self.root))
                self.assertNotEqual(full_key, artifact.inputs(self.root))
                artifact.verify_engine(self.cache, self.root, False)

    def test_new_web_runtime_assets_and_unknown_source_inputs_invalidate_engine(self):
        engine_key = artifact.engine_inputs(self.root)
        for name in ('deploy/web/engine/new-runtime.js', 'new-build-input'):
            with self.subTest(path=name):
                path = self.write(artifact.SOURCE + name, 'new input')
                subprocess.run(['git', 'add', '.'], cwd=self.root, check=True)
                self.assertNotEqual(engine_key, artifact.engine_inputs(self.root))
                path.unlink()
                subprocess.run(['git', 'add', '-u'], cwd=self.root, check=True)

    def test_round_trip_restores_bindings_and_preserves_compiler_revision(self):
        info = self.pack()
        for name in artifact.ENGINE_PARTS.values():
            shutil.rmtree(self.root / name)
        self.assertEqual(artifact.restore_engine(self.cache, self.root, False), info)
        self.assertEqual(info['revision'], SHA)
        self.assertTrue((self.root / artifact.ENGINE_PARTS['bindings'] / 'Example.ts').is_file())

    def test_optimization_and_source_mismatch_fail_closed(self):
        self.pack(optimized=False)
        artifact.verify_engine(self.cache, self.root)
        with self.assertRaisesRegex(ValueError, 'optimized'):
            artifact.restore_engine(self.cache, self.root, allow_unoptimized=False)
        self.write(artifact.SOURCE + 'src/lib.rs', 'changed Rust')
        with self.assertRaisesRegex(ValueError, 'inputs differ'):
            artifact.restore_engine(self.cache, self.root)

    def test_corruption_missing_files_extra_files_and_symlinks_are_rejected(self):
        for change in ('corrupt', 'missing', 'extra', 'symlink', 'empty-bindings'):
            with self.subTest(change=change):
                self.pack()
                wasm = self.cache / artifact.ENGINE_REQUIRED[0]
                if change == 'corrupt':
                    wasm.write_bytes(wasm.read_bytes() + b'changed')
                elif change == 'missing':
                    wasm.unlink()
                elif change == 'extra':
                    (self.cache / 'pkg/extra.js').write_text('unexpected')
                elif change == 'symlink':
                    wasm.unlink()
                    self.symlink(wasm, self.root / artifact.SOURCE / 'src/lib.rs')
                else:
                    (self.cache / 'bindings/Example.ts').unlink()
                with self.assertRaises(ValueError):
                    artifact.restore_engine(self.cache, self.root)

    def test_warm_build_skips_rust_but_runs_current_web_tests_and_preserves_provenance(self):
        app = self.root / 'apps/bevy-explorer'
        preview = self.root / '.cache/avatar-preview'
        calls = []
        for name in ('index.html', 'app.html', 'engine/headless.html',
                     'bridge-scene/static/BevyExplorerUI/about', 'service_worker.js', 'preview_realm.js'):
            self.write(artifact.SOURCE + 'deploy/web/' + name, 'fixture')
        self.write(artifact.SOURCE + 'LICENSE', 'fixture')
        self.write(artifact.BINDINGS + '/Example.ts', 'export type Example = string;')

        def command(*args, **kwargs):
            calls.append(args)
            if args[0] == 'wasm-pack' or args[:2] == ('bash', './scripts/gen-ts-bindings.sh'):
                self.outputs()
            elif args[1:3] == (str(app / 'build-scene-runtime.py'), '--web'):
                for name in ('pkg-guest/js_guest.wasm', 'pkg-rewrite/scene_rewrite.wasm',
                             'pkg-rewrite/tables.txt', 'pkg-rewrite/library.js'):
                    self.write(artifact.SOURCE + 'deploy/web/engine/' + name,
                               b'\0asm\x01\0\0\0fixture' if name.endswith('.wasm') else 'fixture')
            elif args[:2] == ('bash', './build.sh'):
                self.preview_outputs()
            elif args[-2:] == ('run', 'export-web'):
                self.write(artifact.SOURCE + 'deploy/web/movement-scene/static/MovementScene/about', 'realm')
            elif len(args) > 1 and str(args[1]).endswith('tools/package.py'):
                self.write(Path(args[2]).relative_to(self.root).as_posix() + '/index.html', 'page')
            elif args[0] == 'node':
                self.write(artifact.SOURCE + 'target/sandbox-worker.meta.json',
                           json.dumps({'outputs': {'worker': {'entryPoint': 'worker.js', 'exports': []}}}))
                self.write(artifact.SOURCE + 'deploy/web/engine/pkg/sandbox_worker.bundle.js', 'worker')
            elif len(args) > 2 and args[2] == 'pack':
                artifact.pack(Path(args[3]), self.root, optimized='--unoptimized' not in args)

        with patch.object(build, 'ROOT', self.root), patch.object(build, 'SOURCE', self.source), \
                patch.object(build, 'APP', app), patch.object(build, 'run', side_effect=command), \
                patch.dict(os.environ, {'GITHUB_SHA': SHA}):
            os.environ.pop('PNPM', None)
            build.web(engine_cache=self.cache, preview_cache=preview)
            self.assertEqual(sum(c[0] == 'wasm-pack' for c in calls), 2)
            self.assertTrue(any(c[0] == 'bash' for c in calls))
            self.assertIn(('bash', './build.sh'), calls)
            # The optimized preview is packaged under the size limit.
            self.assertIn(('--max-wasm-gzip', str(build.PREVIEW_MAX_WASM_GZIP)),
                          [c[3:5] for c in calls if str(c[1]).endswith('tools/package.py')])
            self.assertFalse((self.cache / 'pkg/sandbox_worker.bundle.js').exists())
            calls.clear()
            with patch.dict(os.environ, {'GITHUB_SHA': 'b' * 40}):
                build.web(no_opt=True, engine_cache=self.cache, preview_cache=preview)
        self.assertFalse(any(c[0] in ('wasm-pack', 'bash') for c in calls))
        self.assertNotIn(('corepack', 'pnpm@12.21.0', '--dir', 'react-web', 'run', 'test:shared-inputs'), calls)
        self.assertIn(('node', './react-web/scripts/shared-inputs.mjs', '--check'), calls)
        # What scenes run in is placed by its own script, which builds it where no build is handed over.
        self.assertIn((sys.executable, str(app / 'build-scene-runtime.py'), '--web', '--sdk'), calls)
        self.assertIn(('corepack', 'pnpm@12.21.0', '--dir', 'react-web', 'run', 'test'), calls)
        self.assertIn(('corepack', 'pnpm@12.21.0', '--dir', 'react-web', 'run', 'build'), calls)
        self.assertIn(('corepack', 'pnpm@12.21.0', '--dir', 'react-web/bridge-scene', 'run', 'bundle'), calls)
        self.assertIn(('corepack', 'pnpm@12.21.0', '--dir', 'react-web/bridge-scene',
                       'install', '--frozen-lockfile', '--ignore-scripts'), calls)
        self.assertIn(('node', str(self.root / 'tooling/check-local-hashing.mjs'),
                       str(self.source / 'react-web/bridge-scene')), calls)
        self.assertIn(('corepack', 'pnpm@12.21.0', '--dir', 'react-web',
                       'install', '--frozen-lockfile', '--ignore-scripts'), calls)
        self.assertIn(('corepack', 'pnpm@12.21.0', '--dir', 'movement-scene',
                       'install', '--frozen-lockfile', '--ignore-scripts'), calls)
        self.assertIn(('corepack', 'pnpm@12.21.0', '--dir', 'movement-scene', 'run', 'export-web'), calls)
        self.assertTrue((app / 'dist/web/movement-scene/static/MovementScene/about').is_file())
        self.assertTrue(any(c[0] == 'node' for c in calls))
        meta = artifact.verify(app / 'dist/web', self.root, allow_unoptimized=False)
        self.assertEqual(meta['engine']['revision'], SHA)
        self.assertEqual(meta['preview']['revision'], SHA)
        self.assertEqual(meta['build_revision'], 'b' * 40)
        self.assertTrue(meta['optimized'])

    def test_a_shell_that_carries_pnpm_runs_it_in_place_of_corepack(self):
        with patch.dict(os.environ, {'PNPM': 'pnpm'}):
            self.assertEqual(build.pnpm(), ('pnpm',))

    def test_without_a_shell_pnpm_corepack_runs_the_pinned_version(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('PNPM', None)
            self.assertEqual(build.pnpm(), ('corepack', 'pnpm@12.21.0'))

    def test_target_only_runs_the_cargo_steps_of_a_shared_build_and_nothing_else(self):
        calls = []

        def command(*args, **kwargs):
            calls.append((args, kwargs.get('env') or {}))

        def run(*flags):
            calls.clear()
            with patch.object(build, 'ROOT', self.root), patch.object(build, 'SOURCE', self.source), \
                    patch.object(build, 'run', side_effect=command), \
                    patch.object(sys, 'argv', ['build-web.py', *flags]):
                build.main()
            return [args for args, _ in calls]

        cargo = ('cargo', 'build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
                 '--lib', '-p', 'decentra-bevy', '-p', 'dcl_scene_wasm', '--no-default-features',
                 '--features=decentra-bevy/livekit,decentra-bevy/social,decentra-bevy/media-player')
        # The bindings script compiles a test build in the same target.
        bindings = ('bash', './scripts/gen-ts-bindings.sh')
        self.assertEqual(run('--no-opt', '--target-only'), [cargo, bindings])
        # The settings Cargo hashes are the ones of a pull request's shared build.
        environment = calls[0][1]
        self.assertEqual(environment['CARGO_PROFILE_RELEASE_CODEGEN_UNITS'], '16')
        self.assertEqual(environment['RUSTUP_TOOLCHAIN'], 'nightly-2026-04-15')
        self.assertEqual(run('--target-only'), [cargo, bindings])
        self.assertNotIn('CARGO_PROFILE_RELEASE_CODEGEN_UNITS', calls[0][1])
        # This mode packs no engine and takes no engine option.
        for flags in (('--engine-cache', str(self.root / 'engine')), ('--shared-build',)):
            with self.assertRaises(SystemExit), patch.object(sys, 'stderr'):
                run('--target-only', *flags)
            self.assertEqual(calls, [])
        self.assertFalse((self.root / 'engine').exists())


if __name__ == '__main__':
    unittest.main()
