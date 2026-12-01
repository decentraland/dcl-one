"""Fit relative native toe heights on the DCL rig, into a separate comparison bank."""
import json
import sys
from pathlib import Path
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0,str(Path(__file__).resolve().parent))
from fit_player_feet import bake_piece

local = Path(__file__).resolve().parents[2] / '.local'
source_dir = local / 'player-clips'
output = local / 'orpan-fit-bank'
meta = json.loads((local / 'orpan-port/meta.json').read_text())
_, offset, count, _ = next(a for a in meta['arrays'] if a[0] == 'P')
points = np.memmap(local / 'orpan-port/database.bin', dtype='<f4', mode='r', offset=offset,
                   shape=(count,)).reshape(-1, len(meta['SYN']['names']), 3)
toe_indices = [meta['SYN']['names'].index(side+'Toe') for side in ('Left','Right')]
scale = json.loads((local/'dcl-retarget/orpan-bind.ts').read_text().split('export const rest = ')[1])['scale']


pieces = json.loads((source_dir/'manifest.json').read_text())['orpan']
heights = points[:,toe_indices,1] * scale
metrics = [bake_piece(p, source_dir, output, heights) for p in pieces]
(output/'fit-metrics.json').write_text(json.dumps(metrics,indent=2))
print(json.dumps(dict(pieces=len(metrics),frames=sum(p['frames'] for p in metrics),
                      clamped=sum(p['clamped'] for p in metrics))))
