import { engine, Transform, MeshRenderer, Material } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Vector3, Color3, Color4 } from '@dcl/sdk/math';
import type { BrokenAsset } from '@dcl/inspector-bevy-protocol';

import { getSceneOffset } from './gizmo';

/**
 * Draw a placeholder marker for each entity whose GltfContainer asset is missing or invalid (#1465). The engine renders nothing for a broken GLTF, so the inspector sends their world positions and this renders an always-visible emissive magenta box at each. It uses plain SDK components, so it bypasses the inspected scene's content map.
 */

// Bright, emissive magenta: reads as a warning, not scene geometry.
const MARKER_COLOR = Color3.create(1, 0.15, 0.9);
const MARKER_SIZE = 0.5;

let markers: Entity[] = [];

function clear(): void {
  for (const marker of markers) engine.removeEntity(marker);
  markers = [];
}

let lastAssets: BrokenAsset[] = [];

export function redrawBrokenAssets(): void {
  setBrokenAssets(lastAssets);
}

export function setBrokenAssets(assets: BrokenAsset[]): void {
  clear();
  lastAssets = assets;
  const offset = getSceneOffset();
  for (const asset of assets) {
    const marker = engine.addEntity();
    Transform.create(marker, {
      position: Vector3.add(
        Vector3.create(asset.position.x, asset.position.y, asset.position.z),
        offset,
      ),
      scale: Vector3.create(MARKER_SIZE, MARKER_SIZE, MARKER_SIZE),
    });
    MeshRenderer.setBox(marker);
    Material.setPbrMaterial(marker, {
      albedoColor: Color4.create(MARKER_COLOR.r, MARKER_COLOR.g, MARKER_COLOR.b, 0.9),
      emissiveColor: MARKER_COLOR,
      emissiveIntensity: 0.6,
    });
    markers.push(marker);
  }
}
