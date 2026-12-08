import type { Document, Transform } from '@gltf-transform/core';
import { dedup, prune, reorder, weld } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';

import type { MeshOptions } from '/shared/types/optimizer';

// DCL-runtime safety: mirrors the gltfpack flag set SceneOptimizer PR #6 validated on Genesis Plaza. gltf-transform is
// another engine, but the gotcha reproduces, so the mitigation does too. Not mirrored: -kn (nothing here merges nodes;
// joining breaks `_collider` lookup) and -vpf/-vtf (they matter only once geometry is quantized, which this pass does not do).
//   -kv (keep unused vertex attributes) -> prune({ keepAttributes: true }): DCL textures material-less image-plane meshes at
//       runtime, and their UVs look unused to prune. This bites even at default settings.

export async function runMeshPass(document: Document, _options: MeshOptions): Promise<void> {
  await MeshoptEncoder.ready;

  const transforms: Transform[] = [weld()];

  // keepLeaves: empty marker nodes (an "Empty"/"bellMOVE" with no mesh) are exactly what a
  // scene targets by name through GltfNodeModifiers; prune's default drops them.
  transforms.push(
    reorder({ encoder: MeshoptEncoder }),
    dedup(),
    prune({ keepAttributes: true, keepLeaves: true }),
  );

  await document.transform(...transforms);
}
