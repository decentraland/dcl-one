"""Stage the DCL running pivot comparison as a separate SDK portable."""

import json
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools'))

from prepare_arcade import Clip, add_pose_rows

LOCAL = ROOT / '.local'
BASE = LOCAL / 'arcade-contact'
STUDY = LOCAL / 'dcl-pivot-ab'
SCENE = STUDY / 'scene'


def stage():
    assets = SCENE / 'assets' / 'animations'
    src = SCENE / 'src'
    src.mkdir(parents=True, exist_ok=True)
    assets.mkdir(parents=True, exist_ok=True)
    for file in ('main.crdt', '.dclignore', 'tsconfig.json'):
        shutil.copy2(BASE / file, SCENE / file)
    for file in ('index.ts', 'controller.ts', 'pose-match.ts', 'dcl-pivot-brake.ts'):
        shutil.copy2(ROOT / 'arcade' / file, src / file)

    base_data, base_features = (BASE / 'src' / 'turn-data.ts').read_text(encoding='utf-8').splitlines()
    data = json.loads(base_data.removeprefix('export default ').removesuffix(' as const'))
    rows = json.loads(base_features.removeprefix('export const features = new Float32Array(').removesuffix(')'))
    for name in data['poses']:
        file = Path(name).name
        shutil.copy2(BASE / 'assets' / 'animations' / file, assets / file)

    replay = json.loads((STUDY / 'brake' / 'jog-w-to-s-60hz.json').read_text(encoding='utf-8'))
    clip_end = replay['markers']['clipEnd']
    comparison = [{'id': 'quick', 'label': 'DCL cycles · Quick'}, {'id': 'brake', 'label': 'DCL cycles · Brake'}]
    variants = (
        ('generated', 'Generated · IK', 'generated', None),
        ('authored', 'Blender · Refined', 'authored-refined', None),
        ('o3de', 'O3DE · Adapted', 'donor', 'DCL_Pivot_O3DE_'),
        ('100style', '100STYLE · Adapted', 'donor', 'DCL_Pivot_100STYLE_'),
    )
    for variant, label, folder, prefix in variants:
        bank = STUDY / folder
        manifest = json.loads((bank / 'manifest.json').read_text(encoding='utf-8-sig'))
        clips = []
        for entry in manifest['clips']:
            file = entry['file']
            if prefix and not file.startswith(prefix):
                continue
            if Path(file).name != file or Path(file).suffix != '.glb' or entry['side'] not in (-1, 1):
                raise ValueError(f'Invalid {variant} clip: {entry}')
            target = assets / f'DCL_Pivot_{variant}_{"L" if entry["side"] < 0 else "R"}.glb'
            expected = Clip(assets / 'Jog.glb')
            adapted = Clip(bank / file)
            if [node['name'] for node in adapted.nodes] != [node['name'] for node in expected.nodes]:
                raise ValueError(f'{file}: skeleton node order differs from stock Jog')
            if abs(adapted.duration - clip_end) > 1e-5 or abs(adapted.duration - entry['duration']) > 1e-5:
                raise ValueError(f'{file}: expected a {clip_end:.3f} second sample including recovery')
            if not (0 <= entry['exitTime'] < expected.duration and 0 <= entry['entryTime'] < expected.duration):
                raise ValueError(f'{file}: invalid stock cycle phases')
            shutil.copy2(bank / file, target)
            add_pose_rows(target, data['poses'], rows, False)
            clips.append({'src': f'assets/animations/{target.name}', 'side': entry['side'],
                          'duration': adapted.duration, 'exitTime': entry['exitTime']})
        if sorted(clip['side'] for clip in clips) != [-1, 1]:
            raise ValueError(f'{variant}: expected one pivot in each direction')
        comparison.append({'id': variant, 'label': label, 'clips': clips})
    data['comparison'] = comparison
    (src / 'turn-data.ts').write_text(
        f'export default {json.dumps(data, separators=(",", ":"))} as const\n'
        f'export const features = new Float32Array({json.dumps(rows)})\n', encoding='utf-8')

    package = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
    package['scripts'] = {'build': package['scripts']['build'],
                          'preview': package['scripts']['preview'].replace('8127', '8234')}
    (SCENE / 'package.json').write_text(json.dumps(package), encoding='utf-8')
    scene = json.loads((BASE / 'scene.json').read_text(encoding='utf-8'))
    scene['display'] = {'title': 'DCL Running Pivot Comparison', 'description': 'Compare running reversals on the DCL avatar'}
    (SCENE / 'scene.json').write_text(json.dumps(scene), encoding='utf-8')
    print(f'{len(comparison)} modes, {len(data["poses"])} animation files in {SCENE}')


if __name__ == '__main__':
    stage()
