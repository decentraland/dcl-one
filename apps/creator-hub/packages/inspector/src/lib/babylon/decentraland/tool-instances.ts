import * as BABYLON from '@babylonjs/core';

import type { ToolInstanceSet } from '../../renderer/types';
import { loadAssetContainer } from './sdkComponents/gltf-container';
import type { SceneContext } from './SceneContext';

/**
 * Babylon's copies of scene models for editor tools ({@link RendererToolSurface.setInstances}).
 * Each model file loads once; each set clones its meshes once and draws every copy as a thin
 * instance of them, so a thousand trees are one draw per mesh. A thin instance's matrix is
 * applied before the mesh's own world matrix, which holds the glTF's handedness turn, so a
 * copy at `I` (scene space, which is Babylon's world here) draws with `W · I · W⁻¹`: the
 * mesh's place in the model, then the copy's transform, with the turn taken back out.
 */
type Live = {
  src: string;
  /** Null while the model loads, or when it could not. */
  roots: BABYLON.Node[] | null;
  meshes: Array<{ mesh: BABYLON.Mesh; world: BABYLON.Matrix; inverse: BABYLON.Matrix }>;
  materials: BABYLON.Material[];
  /** The set to draw once loaded, and after. */
  next: ToolInstanceSet;
};

export function createToolInstances(context: SceneContext) {
  const scene = context.scene;
  const containers = new Map<string, Promise<BABYLON.AssetContainer | null>>();
  const sets = new Map<string, Live>();
  let disposed = false;

  const loadModel = (src: string) => {
    let found = containers.get(src);
    if (!found) {
      found = (async () => {
        const content = await context.getFile(src);
        if (!content) return null;
        const base = src.split('/').slice(0, -1).join('/');
        const name =
          src +
          '?sceneId=' +
          encodeURIComponent(context.loadableScene.id) +
          '&base=' +
          encodeURIComponent(base);
        const file = new File([content as BlobPart], name);
        const extension = src.toLowerCase().endsWith('.gltf') ? '.gltf' : '.glb';
        return new Promise<BABYLON.AssetContainer | null>(resolve =>
          loadAssetContainer(
            file,
            scene,
            container => {
              // Kept out of the scene: only the clones below draw. The glTF loader's
              // `blend` alpha reads from the albedo texture, as an entity's model does.
              for (const ag of container.animationGroups) ag.stop();
              for (const material of container.materials) {
                if (material instanceof BABYLON.PBRMaterial && material.alphaMode === 2) {
                  if (material.albedoTexture) {
                    material.albedoTexture.hasAlpha = true;
                    material.useAlphaFromAlbedoTexture = true;
                  }
                }
              }
              resolve(container);
            },
            undefined,
            () => resolve(null),
            extension,
          ),
        );
      })().catch(() => null);
      containers.set(src, found);
    }
    return found;
  };

  const draw = (live: Live) => {
    if (!live.roots) return;
    const copies = [...live.next.instances.values()];
    const at = new BABYLON.Matrix();
    const scratch = new BABYLON.Matrix();
    const rotation = new BABYLON.Quaternion();
    const position = new BABYLON.Vector3();
    const scaling = new BABYLON.Vector3();
    for (const { mesh, world, inverse } of live.meshes) {
      const buffer = new Float32Array(copies.length * 16);
      copies.forEach((copy, i) => {
        position.set(copy.position.x, copy.position.y, copy.position.z);
        rotation.set(copy.rotation.x, copy.rotation.y, copy.rotation.z, copy.rotation.w);
        scaling.set(copy.scale.x, copy.scale.y, copy.scale.z);
        BABYLON.Matrix.ComposeToRef(scaling, rotation, position, at);
        world.multiplyToRef(at, scratch);
        scratch.multiplyToRef(inverse, at);
        at.copyToArray(buffer, i * 16);
      });
      mesh.thinInstanceSetBuffer('matrix', buffer, 16, false);
      mesh.setEnabled(copies.length > 0);
    }
  };

  const remove = (live: Live) => {
    for (const root of live.roots ?? []) root.dispose(false, false);
    for (const material of live.materials) material.dispose(false, false);
    live.roots = null;
    live.meshes = [];
    live.materials = [];
  };

  const start = (id: string, set: ToolInstanceSet) => {
    const live: Live = { src: set.src, roots: null, meshes: [], materials: [], next: set };
    sets.set(id, live);
    void loadModel(set.src).then(container => {
      if (!container || disposed || sets.get(id) !== live) return;
      const entries = container.instantiateModelsToScene(name => name, true, {
        doNotInstantiate: true,
      });
      for (const group of entries.animationGroups) group.dispose();
      for (const skeleton of entries.skeletons) skeleton.dispose();
      live.roots = entries.rootNodes;
      const materials = new Set<BABYLON.Material>();
      for (const root of entries.rootNodes) {
        const meshes = root.getChildMeshes(false);
        if (root instanceof BABYLON.AbstractMesh) meshes.push(root);
        for (const mesh of meshes) {
          mesh.isPickable = false;
          mesh.checkCollisions = false;
          if (mesh.material) materials.add(mesh.material);
          const drawn =
            mesh instanceof BABYLON.Mesh &&
            mesh.getTotalVertices() > 0 &&
            mesh.visibility > 0 &&
            !mesh.name.toLowerCase().includes('collider');
          if (!drawn) {
            // A node holding others, such as the glTF's `__root__`, stays on for its children.
            if (mesh.getChildMeshes(true).length === 0) mesh.setEnabled(false);
            continue;
          }
          mesh.skeleton = null;
          mesh.alwaysSelectAsActiveMesh = true;
          const world = mesh.computeWorldMatrix(true).clone();
          live.meshes.push({ mesh, world, inverse: world.clone().invert() });
        }
      }
      live.materials = [...materials];
      draw(live);
    });
  };

  return {
    set(id: string, set: ToolInstanceSet | null) {
      const live = sets.get(id);
      if (!set) {
        if (live) remove(live);
        sets.delete(id);
        return;
      }
      if (!live || live.src !== set.src) {
        if (live) remove(live);
        start(id, set);
        return;
      }
      live.next = set;
      draw(live);
    },
    dispose() {
      disposed = true;
      for (const live of sets.values()) remove(live);
      sets.clear();
      for (const container of containers.values()) {
        void container.then(c => c?.dispose());
      }
      containers.clear();
    },
  };
}
