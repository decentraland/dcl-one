"""Unit tests for staging externalized Explorer web assets."""
from __future__ import annotations

import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'rendering/bevy-explorer/source/scripts/stage-web-assets.py'
SPEC = importlib.util.spec_from_file_location('stage_web_assets', SCRIPT)
stage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(stage)


class StageWebAssetsTests(unittest.TestCase):
    def test_stages_only_policy_external_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'assets'
            # Pre-seed a stale file to verify staging cleans the output directory.
            out.mkdir()
            stale = out / 'stale.txt'
            stale.write_text('stale')

            staged = stage.stage_web_assets(output_dir=out)
            self.assertFalse(stale.exists())
            self.assertGreater(len(staged), 100)

            # Spot-check externalized groups are staged.
            for expected in (
                'lobby_stage/podium.glb',
                'animations/glide.glb',
                'landscape/layout/landscape.trees',
                'sounds/ui/toggle_enable.wav',
                'nft_shapes/Classic.glb',
                'sky/horizon_noise.png',
            ):
                self.assertIn(expected, staged)
                self.assertTrue((out / expected).is_file(), f'missing staged asset: {expected}')

            # Boot-embedded and test-only/dead assets must never be staged.
            for excluded in (
                'shaders/bound_material.wgsl',
                'avatars/ghost_body.glb',
                'animations/idle.glb',
                'images/grid.png',
            ):
                self.assertNotIn(excluded, staged)
                self.assertFalse((out / excluded).exists(), f'unexpected staged asset: {excluded}')

            self.assertFalse(any(p.startswith('images/screenshots/') for p in staged))
            self.assertFalse(any(p.startswith('images/skybox/') for p in staged))

    def test_rejects_git_lfs_pointer(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / 'src'
            (src / 'lobby_stage').mkdir(parents=True)
            (src / 'lobby_stage/podium.glb').write_bytes(
                b'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 10\n'
            )
            with self.assertRaisesRegex(RuntimeError, 'Git LFS pointer'):
                stage.stage_web_assets(assets_src=src, output_dir=tmp_path / 'out')

    def test_rejects_symlinks_and_forbidden_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            secret = tmp_path / 'outside.txt'
            secret.write_text('secret')

            src = tmp_path / 'src'
            (src / 'lobby_stage').mkdir(parents=True)
            (src / 'lobby_stage/podium.glb').symlink_to(secret)
            with self.assertRaisesRegex(RuntimeError, 'Symlinked asset'):
                stage.stage_web_assets(assets_src=src, output_dir=tmp_path / 'out')

            # Reject symlinked output directory
            (src / 'lobby_stage/podium.glb').unlink()
            (src / 'lobby_stage/podium.glb').write_bytes(b'glb-bytes')
            real_out = tmp_path / 'real_out'
            real_out.mkdir()
            sym_out = tmp_path / 'sym_out'
            sym_out.symlink_to(real_out)
            with self.assertRaisesRegex(RuntimeError, 'symlinked output directory'):
                stage.stage_web_assets(assets_src=src, output_dir=sym_out)

            # Reject forbidden dead-asset paths without wiping prior output
            out2 = tmp_path / 'out2'
            out2.mkdir()
            sentinel = out2 / 'keep.txt'
            sentinel.write_text('keep')
            (src / 'images/skybox').mkdir(parents=True)
            (src / 'images/skybox/skybox_cubemap.png').write_bytes(b'png')
            with self.assertRaisesRegex(RuntimeError, 'Forbidden dead asset'):
                stage.stage_web_assets(assets_src=src, output_dir=out2)
            self.assertTrue(sentinel.exists())

    def test_parse_rust_str_slice_ignores_comments(self):
        sample = '''
        pub const WEB_EXTERNAL_PREFIXES: &[&str] = &[
            // "commented_out/"
            /* "block_commented/" */
            "lobby_stage/",
            "sky/", // "inline_comment/"
        ];
        '''
        self.assertEqual(
            stage.parse_rust_str_slice(sample, 'WEB_EXTERNAL_PREFIXES'),
            ('lobby_stage/', 'sky/'),
        )


if __name__ == '__main__':
    unittest.main()
