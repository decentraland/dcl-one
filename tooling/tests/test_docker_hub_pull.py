import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / 'tooling/docker-hub-pull.sh'
DOCKERFILES = ('apps/bevy-explorer/Dockerfile.headless', 'apps/bevy-explorer/Dockerfile.satellite',
               'apps/bevy-explorer/Dockerfile.web', 'services/catalyst/scene-supervisor/Dockerfile')
FAKE_DOCKER = '''#!/usr/bin/env bash
ref="${!#}"
echo "$ref" >> "$PULLS"
for refused in $REFUSED; do
  case "$ref" in "$refused"/*) echo "refused: $ref" >&2; exit 1 ;; esac
done
echo "pulled: $ref"
'''


class DockerHubPullTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.dir = Path(temporary.name)
        docker = self.dir / 'docker'
        docker.write_text(FAKE_DOCKER)
        docker.chmod(0o755)

    def pull(self, *args, refused=''):
        pulls = self.dir / 'pulls'
        pulls.write_text('')
        env = {**os.environ, 'PATH': f'{self.dir}{os.pathsep}{os.environ["PATH"]}', 'PULLS': str(pulls),
               'REFUSED': refused}
        result = subprocess.run([str(HELPER), *args], cwd=ROOT, env=env, capture_output=True, text=True)
        return result, pulls.read_text().split()

    def test_each_dockerfile_pulls_its_one_pinned_base(self):
        for dockerfile in DOCKERFILES:
            with self.subTest(dockerfile):
                bases = re.findall(r'^FROM \$\{REGISTRY\}/(\S+)', (ROOT / dockerfile).read_text(), re.M)
                self.assertEqual(len(bases), 1)
                self.assertRegex(bases[0], r'^[a-z0-9._-]+:[\w.-]+@sha256:[0-9a-f]{64}$')
                result, pulls = self.pull(dockerfile)
                self.assertEqual((result.returncode, result.stdout), (0, 'docker.io/library\n'), result.stderr)
                self.assertEqual(pulls, ['docker.io/library/' + bases[0]])

    def test_a_refused_pull_takes_every_image_from_ecr_public(self):
        image = 'busybox:1.36.1@sha256:' + 'a' * 64
        result, pulls = self.pull(image, 'apps/bevy-explorer/Dockerfile.web', refused='docker.io/library')
        self.assertEqual((result.returncode, result.stdout), (0, 'public.ecr.aws/docker/library\n'), result.stderr)
        self.assertIn(f'pull from docker.io/library failed: {image}', result.stderr)
        self.assertEqual(pulls[0], 'docker.io/library/' + image)
        self.assertEqual(len(pulls), 3)
        self.assertTrue(all(pull.startswith('public.ecr.aws/docker/library/') for pull in pulls[1:]))

    def test_both_registries_refused_fail(self):
        result, pulls = self.pull('busybox:1', refused='docker.io/library public.ecr.aws/docker/library')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertEqual(len(pulls), 2)

    def test_a_missing_dockerfile_or_no_image_fails_without_pulling(self):
        for args in (('apps/bevy-explorer/Dockerfile.missing',), ('Dockerfile.headles',), ()):
            with self.subTest(args):
                result, pulls = self.pull(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual((result.stdout, pulls), ('', []))


if __name__ == '__main__':
    unittest.main()
