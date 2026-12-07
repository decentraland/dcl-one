import * as BABYLON from '@babylonjs/core';
import type { Entity } from '@dcl/ecs';

import type {
  RendererToolSurface,
  ToolOverlayShape,
  ToolPointerEvent,
  ToolPreviewMesh,
  Unsubscribe,
} from '../../renderer/types';
import type { SceneContext } from './SceneContext';

/**
 * Babylon's {@link RendererToolSurface}. Babylon's world space is the scene's coordinate
 * space here (as `getPointerWorldPoint` already relies on), so rays and meshes cross
 * unconverted. Overlays draw in rendering group 1, which clears depth first, so the brush
 * cursor stays visible over the ground it follows.
 */

let pointerCaptured = false;

/** Read by the click-to-select handler (`setup/input.ts`): a captured press is the tool's. */
export function isToolPointerCaptured(): boolean {
  return pointerCaptured;
}

const RING_SEGMENTS = 64;

function concat(arrays: Uint32Array[]): Uint32Array {
  const out = new Uint32Array(arrays.reduce((n, a) => n + a.length, 0));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function createBabylonToolSurface(
  context: SceneContext,
  getCamera: () => BABYLON.Camera,
): RendererToolSurface & { dispose(): void } {
  const scene = context.scene;
  const listeners = new Set<(event: ToolPointerEvent) => void>();
  const overlays = new Map<string, BABYLON.Mesh[]>();
  const previews = new Map<string, BABYLON.Mesh>();

  const emit = (phase: ToolPointerEvent['phase'], event: PointerEvent | MouseEvent | null) => {
    if (listeners.size === 0) return;
    const ray = scene.createPickingRay(
      scene.pointerX,
      scene.pointerY,
      BABYLON.Matrix.Identity(),
      getCamera(),
    );
    const toolEvent: ToolPointerEvent = {
      phase,
      ray: {
        origin: { x: ray.origin.x, y: ray.origin.y, z: ray.origin.z },
        direction: { x: ray.direction.x, y: ray.direction.y, z: ray.direction.z },
      },
      button: phase === 'down' || phase === 'up' ? (event?.button ?? 0) : -1,
      modifiers: {
        shift: !!event?.shiftKey,
        ctrl: !!(event?.ctrlKey || event?.metaKey),
        alt: !!event?.altKey,
      },
    };
    for (const listener of listeners) listener(toolEvent);
  };

  const pointerObserver = scene.onPointerObservable.add(info => {
    const event = info.event as PointerEvent;
    switch (info.type) {
      case BABYLON.PointerEventTypes.POINTERDOWN:
        emit('down', event);
        break;
      case BABYLON.PointerEventTypes.POINTERUP:
        emit('up', event);
        break;
      case BABYLON.PointerEventTypes.POINTERMOVE:
        emit('move', event);
        break;
    }
  });
  const canvas = scene.getEngine().getRenderingCanvas();
  const onLeave = (event: MouseEvent) => emit('leave', event);
  canvas?.addEventListener('pointerleave', onLeave);

  const clearOverlay = (id: string) => {
    for (const mesh of overlays.get(id) ?? []) mesh.dispose();
    overlays.delete(id);
  };

  const lineMesh = (id: string, points: BABYLON.Vector3[], color: [number, number, number]) => {
    const mesh = BABYLON.MeshBuilder.CreateLines(`tool-overlay:${id}`, { points }, scene);
    mesh.color = new BABYLON.Color3(...color);
    mesh.isPickable = false;
    mesh.renderingGroupId = 1;
    return mesh;
  };

  const shapeMesh = (id: string, shape: ToolOverlayShape) => {
    if (shape.kind === 'polyline') {
      return lineMesh(
        id,
        shape.points.map(p => new BABYLON.Vector3(p.x, p.y, p.z)),
        shape.color,
      );
    }
    const points: BABYLON.Vector3[] = [];
    for (let i = 0; i <= RING_SEGMENTS; i++) {
      const angle = (i / RING_SEGMENTS) * Math.PI * 2;
      points.push(
        new BABYLON.Vector3(
          shape.center.x + Math.cos(angle) * shape.radius,
          shape.center.y,
          shape.center.z + Math.sin(angle) * shape.radius,
        ),
      );
    }
    return lineMesh(id, points, shape.color);
  };

  /** Textures parts share, by URL; they live until the surface goes. */
  const textures = new Map<string, BABYLON.Texture>();
  const texture = (url: string) => {
    let found = textures.get(url);
    if (!found) {
      // glTF's texture space, so a preview lines up with the model baked from it.
      found = new BABYLON.Texture(url, scene, false, false);
      found.wrapU = BABYLON.Texture.WRAP_ADDRESSMODE;
      found.wrapV = BABYLON.Texture.WRAP_ADDRESSMODE;
      textures.set(url, found);
    }
    return found;
  };

  /** What each preview's material was built for, so a redraw rebuilds it only on change. */
  const materialKeys = new Map<string, string>();

  const newMaterial = (name: string, color: ToolPreviewMesh['color'], url?: string) => {
    const material = new BABYLON.StandardMaterial(name, scene);
    material.backFaceCulling = false;
    material.specularColor = BABYLON.Color3.Black();
    material.diffuseColor = new BABYLON.Color3(color[0], color[1], color[2]);
    material.alpha = color[3];
    if (url) material.diffuseTexture = texture(url);
    return material;
  };

  const disposeMaterial = (mesh: BABYLON.Mesh) => {
    const material = mesh.material;
    if (material instanceof BABYLON.MultiMaterial) {
      for (const sub of material.subMaterials) sub?.dispose();
    }
    material?.dispose();
    mesh.material = null;
  };

  const applyPreview = (id: string, preview: ToolPreviewMesh) => {
    let mesh = previews.get(id);
    if (!mesh) {
      mesh = new BABYLON.Mesh(`tool-preview:${id}`, scene);
      mesh.isPickable = false;
      previews.set(id, mesh);
    }
    const parts = preview.parts ?? [{ indices: preview.indices }];
    const data = new BABYLON.VertexData();
    data.positions = preview.positions;
    data.indices = parts.length === 1 ? parts[0].indices : concat(parts.map(p => p.indices));
    if (preview.normals) {
      data.normals = preview.normals;
    } else {
      const normals: number[] = [];
      BABYLON.VertexData.ComputeNormals(preview.positions, data.indices, normals);
      data.normals = normals;
    }
    if (preview.colors) data.colors = preview.colors;
    if (preview.uvs) data.uvs = preview.uvs;
    data.applyToMesh(mesh, true);
    if (!preview.colors) mesh.removeVerticesData(BABYLON.VertexBuffer.ColorKind);

    const key = JSON.stringify([preview.color, parts.map(p => p.texture ?? '')]);
    if (materialKeys.get(id) !== key) {
      disposeMaterial(mesh);
      materialKeys.set(id, key);
      if (parts.length === 1) {
        mesh.material = newMaterial(`tool-preview:${id}`, preview.color, parts[0].texture);
      } else {
        const multi = new BABYLON.MultiMaterial(`tool-preview:${id}`, scene);
        parts.forEach((part, i) =>
          multi.subMaterials.push(
            newMaterial(`tool-preview:${id}:${i}`, preview.color, part.texture),
          ),
        );
        mesh.material = multi;
      }
    }
    mesh.subMeshes = [];
    const vertexCount = preview.positions.length / 3;
    let start = 0;
    parts.forEach((part, i) => {
      new BABYLON.SubMesh(i, 0, vertexCount, start, part.indices.length, mesh!);
      start += part.indices.length;
    });
  };

  const removePreview = (id: string) => {
    const mesh = previews.get(id);
    if (!mesh) return;
    disposeMaterial(mesh);
    mesh.dispose();
    previews.delete(id);
    materialKeys.delete(id);
  };

  return {
    capturePointer(on) {
      pointerCaptured = on;
    },
    onPointer(cb): Unsubscribe {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    setOverlay(id, shapes) {
      clearOverlay(id);
      if (!shapes || shapes.length === 0) return;
      overlays.set(
        id,
        shapes.map(shape => shapeMesh(id, shape)),
      );
    },
    setPreviewMesh(id, preview) {
      if (preview) applyPreview(id, preview);
      else removePreview(id);
    },
    setEntitiesHidden(entities: Entity[], hidden: boolean) {
      for (const entity of entities) {
        context.getEntityOrNull(entity)?.setEnabled(!hidden);
      }
    },
    dispose() {
      pointerCaptured = false;
      listeners.clear();
      scene.onPointerObservable.remove(pointerObserver);
      canvas?.removeEventListener('pointerleave', onLeave);
      for (const id of [...overlays.keys()]) clearOverlay(id);
      for (const id of [...previews.keys()]) removePreview(id);
      for (const t of textures.values()) t.dispose();
      textures.clear();
    },
  };
}
