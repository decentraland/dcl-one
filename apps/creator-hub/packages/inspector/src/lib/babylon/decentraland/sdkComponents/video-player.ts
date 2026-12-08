import type * as BABYLON from '@babylonjs/core';
import { Mesh, Vector3, VertexBuffer } from '@babylonjs/core';
import { ComponentType, type PBVideoPlayer } from '@dcl/ecs';
import videoPlayerGlbDataUrl from '../../assets/video_player.glb';
import type { ComponentOperation } from '../component-operations';
import type { EcsEntity } from '../EcsEntity';
import { loadBundledGltf } from './gltf-container';

const UV_REGION = {
  uMin: 0,
  vMin: 0.65,
  uMax: 0.435,
  vMax: 1,
};

/** UV flips from the mesh transform, data-driven by its scale sign pattern. */
const analyzeMeshOrientation = (mesh: BABYLON.AbstractMesh): { flipU: boolean; flipV: boolean } => {
  const worldMatrix = mesh.computeWorldMatrix(true);
  const scaling = new Vector3();
  worldMatrix.decompose(scaling);

  const axes = {
    x: scaling.x < 0,
    y: scaling.y < 0,
    z: scaling.z < 0,
  };

  const isUniformXZ = Math.abs(Math.abs(scaling.x) - Math.abs(scaling.z)) < 0.01;

  const hasReversedUVs = analyzeUVWinding(mesh);

  return determineUVFlips(axes, isUniformXZ, hasReversedUVs);
};

/** UV flips from the axis negation pattern, via a declarative rule set. */
const determineUVFlips = (
  axes: { x: boolean; y: boolean; z: boolean },
  isUniformXZ: boolean,
  hasReversedUVs: boolean,
): { flipU: boolean; flipV: boolean } => {
  const negativeCount = Object.values(axes).filter(Boolean).length;

  if (negativeCount === 1) {
    if (axes.x) return { flipU: true, flipV: false };
    if (axes.z) return { flipU: false, flipV: true };

    if (axes.y) {
      const flipU = isUniformXZ ? !hasReversedUVs : hasReversedUVs;
      return { flipU, flipV: false };
    }
  }

  if (negativeCount >= 2) {
    return { flipU: true, flipV: true };
  }

  return { flipU: false, flipV: false };
};

/** True when sampled triangles wind clockwise, i.e. the UVs are reversed. */
const analyzeUVWinding = (mesh: BABYLON.AbstractMesh): boolean => {
  if (!(mesh instanceof Mesh)) return false;

  const uvs = mesh.getVerticesData(VertexBuffer.UVKind);
  const indices = mesh.getIndices();

  if (!uvs || !indices || indices.length < 3) return false;

  const maxSamples = Math.min(10, Math.floor(indices.length / 3));
  const step = Math.floor(indices.length / 3 / maxSamples);
  let totalSignedArea = 0;
  let validSamples = 0;

  for (let i = 0; i < maxSamples; i++) {
    const triIndex = i * step * 3;
    const [idx0, idx1, idx2] = [
      indices[triIndex] * 2,
      indices[triIndex + 1] * 2,
      indices[triIndex + 2] * 2,
    ];

    const signedArea =
      (uvs[idx1] - uvs[idx0]) * (uvs[idx2 + 1] - uvs[idx0 + 1]) -
      (uvs[idx2] - uvs[idx0]) * (uvs[idx1 + 1] - uvs[idx0 + 1]);

    if (Math.abs(signedArea) > 0.0001) {
      totalSignedArea += signedArea;
      validSamples++;
    }
  }

  const averageSignedArea = validSamples > 0 ? totalSignedArea / validSamples : 0;

  return averageSignedArea < -0.01;
};

const adjustMeshUVs = (mesh: BABYLON.AbstractMesh, entity: EcsEntity) => {
  if (!(mesh instanceof Mesh)) {
    return;
  }

  const uvs = mesh.getVerticesData(VertexBuffer.UVKind);
  if (!uvs) {
    return;
  }

  const context = entity.context.deref();
  if (!context) {
    return;
  }

  const { uMin, vMin, uMax, vMax } = UV_REGION;
  const uRange = uMax - uMin;
  const vRange = vMax - vMin;

  const hasMeshRenderer = context.MeshRenderer.has(entity.entityId);
  const hasGltfContainer = context.GltfContainer.has(entity.entityId);

  let shouldFlipU = false;
  let shouldFlipV = false;

  if (hasMeshRenderer) {
    // MeshRenderer primitives carry a negative Z scale: they need a V flip, not a U flip.
    shouldFlipU = false;
    shouldFlipV = true;
  } else if (hasGltfContainer) {
    const orientation = analyzeMeshOrientation(mesh);
    shouldFlipU = orientation.flipU;
    shouldFlipV = orientation.flipV;
  }

  const adjustedUVs = uvs.map((value, index) => {
    if (index % 2 === 0) {
      const mappedU = uMin + value * uRange;
      return shouldFlipU ? uMin + uMax - mappedU : mappedU;
    } else {
      const mappedV = vMin + value * vRange;
      return shouldFlipV ? vMin + vMax - mappedV : mappedV;
    }
  });

  mesh.setVerticesData(VertexBuffer.UVKind, adjustedUVs);
};

const loadVideoPlayerGLB = async (entity: EcsEntity): Promise<BABYLON.Material | null> => {
  if (entity.videoPlayerMaterialAssetContainer) {
    return entity.videoPlayerMaterialAssetContainer.materials[0] || null;
  }

  if (entity.isVideoPlayerMaterialLoading()) {
    const assetContainer = await entity.onVideoPlayerMaterialLoaded();
    return assetContainer.materials[0] || null;
  }

  const assetContainer = await loadBundledGltf(entity, videoPlayerGlbDataUrl, 'video_player.glb');

  assetContainer.meshes
    .filter(mesh => mesh.name === '__root__')
    .forEach(mesh => {
      mesh.parent = entity;
      mesh.setEnabled(false);
    });

  if (assetContainer.materials.length > 0) {
    entity.setVideoPlayerMaterialAssetContainer(assetContainer);
    return assetContainer.materials[0];
  }

  return null;
};

/** Applies the video material to the entity's mesh renderer; call on each create or update. */
export const applyVideoPlayerMaterial = async (entity: EcsEntity): Promise<void> => {
  const context = entity.context.deref();
  if (!context) {
    return;
  }

  const hasVideoPlayer = context.VideoPlayer.has(entity.entityId);
  if (!hasVideoPlayer || !entity.meshRenderer) {
    return;
  }

  try {
    const glbMaterial = await loadVideoPlayerGLB(entity);

    if (glbMaterial && entity.meshRenderer) {
      adjustMeshUVs(entity.meshRenderer, entity);

      entity.meshRenderer.material = glbMaterial;
    }
  } catch (error) {
    console.error('Error applying video player material:', error);
  }
};

/** Applies the video material to the GLTF container meshes; call on each load. */
export const applyVideoPlayerMaterialToGltf = async (entity: EcsEntity): Promise<void> => {
  const context = entity.context.deref();
  if (!context) {
    return;
  }

  const hasVideoPlayer = context.VideoPlayer.has(entity.entityId);
  if (!hasVideoPlayer || !entity.gltfContainer) {
    return;
  }

  try {
    const glbMaterial = await loadVideoPlayerGLB(entity);

    if (glbMaterial && entity.gltfContainer) {
      const childMeshes = entity.gltfContainer.getChildMeshes(false);

      for (const mesh of childMeshes) {
        adjustMeshUVs(mesh, entity);

        mesh.material = glbMaterial;
      }
    }
  } catch (error) {
    console.error('Error applying video player material to GLTF:', error);
  }
};

export const putVideoPlayerComponent: ComponentOperation = async (entity, component) => {
  if (component.componentType !== ComponentType.LastWriteWinElementSet) {
    return;
  }

  const newValue = component.getOrNull(entity.entityId) as PBVideoPlayer | null;

  if (!newValue) {
    return;
  }

  if (entity.meshRenderer) {
    await applyVideoPlayerMaterial(entity);
  }

  if (entity.gltfContainer) {
    await applyVideoPlayerMaterialToGltf(entity);
  }
};
