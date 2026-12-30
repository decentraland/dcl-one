import * as BABYLON from '@babylonjs/core';
import type { Entity } from '@dcl/ecs';

import type {
  RendererToolSurface,
  ToolKeyEvent,
  ToolOverlayShape,
  ToolPointerEvent,
  ToolPreviewMesh,
  Unsubscribe,
} from '../../renderer/types';
import { dispatchToolKey } from '../../renderer/tool-keys';
import type { SceneContext } from './SceneContext';
import { createToolInstances } from './tool-instances';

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
  const overlays = new Map<string, BABYLON.LinesMesh[]>();
  const previews = new Map<string, BABYLON.Mesh>();
  const instances = createToolInstances(context);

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
  let hovered = false;
  const onEnter = () => {
    hovered = true;
  };
  const onLeave = (event: MouseEvent) => {
    hovered = false;
    emit('leave', event);
  };
  canvas?.addEventListener('pointerenter', onEnter);
  canvas?.addEventListener('pointerleave', onLeave);
  const keyListeners = new Set<(event: ToolKeyEvent) => boolean | void>();
  const keyWindow = canvas?.ownerDocument?.defaultView ?? null;
  const onKeyDown = (event: KeyboardEvent) => {
    if (hovered && keyListeners.size > 0) dispatchToolKey(keyListeners, event);
  };
  // A release always reaches the tool, so a key held over the viewport can't stay held.
  const onKeyUp = (event: KeyboardEvent) => {
    if (keyListeners.size > 0) dispatchToolKey(keyListeners, event);
  };
  keyWindow?.addEventListener('keydown', onKeyDown, true);
  keyWindow?.addEventListener('keyup', onKeyUp, true);

  const clearOverlay = (id: string) => {
    for (const mesh of overlays.get(id) ?? []) mesh.dispose();
    overlays.delete(id);
  };

  const lineMesh = (id: string, points: BABYLON.Vector3[], color: [number, number, number]) => {
    const mesh = BABYLON.MeshBuilder.CreateLines(
      `tool-overlay:${id}`,
      { points, updatable: true },
      scene,
    );
    mesh.color = new BABYLON.Color3(...color);
    mesh.isPickable = false;
    mesh.renderingGroupId = 1;
    return mesh;
  };

  const shapePoints = (shape: ToolOverlayShape) => {
    if (shape.kind === 'polyline') return shape.points.map(p => new BABYLON.Vector3(p.x, p.y, p.z));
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
    return points;
  };

  /**
   * Draw an overlay's shapes, moving the lines already there when each keeps its number of
   * points: the brush ring redraws every frame, and a new mesh each time would make the scene
   * count its meshes again (the metrics panel listens for meshes coming and going).
   */
  const drawOverlay = (id: string, shapes: ToolOverlayShape[]) => {
    const old = overlays.get(id) ?? [];
    const points = shapes.map(shapePoints);
    const reuse =
      old.length === shapes.length &&
      old.every((mesh, i) => mesh.getTotalVertices() === points[i].length);
    if (!reuse) {
      clearOverlay(id);
      overlays.set(
        id,
        shapes.map((shape, i) => lineMesh(id, points[i], shape.color)),
      );
      return;
    }
    old.forEach((mesh, i) => {
      BABYLON.MeshBuilder.CreateLines(mesh.name, { points: points[i], instance: mesh });
      mesh.color.set(...shapes[i].color);
    });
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

  type Part = NonNullable<ToolPreviewMesh['parts']>[number];

  const newMaterial = (name: string, preview: ToolPreviewMesh, part: Part) => {
    const tint = part.color ?? [1, 1, 1, 1];
    const color = preview.color.map((c, i) => c * tint[i]);
    const url = part.texture;
    if (preview.shading === 'lit' || preview.shading === 'unlit') {
      // What the glTF loader makes of the baked model's material, so the two match.
      const material = new BABYLON.PBRMaterial(name, scene);
      // Not an emissive colour, which the scene's glow would pick up.
      material.unlit = preview.shading === 'unlit';
      material.metallic = 0;
      material.roughness = part.roughness ?? 1;
      // Preview triangles wind counter-clockwise seen from above; left-handed Babylon would cull those tops.
      material.backFaceCulling = false;
      material.albedoColor = new BABYLON.Color3(color[0], color[1], color[2]);
      if (url) material.albedoTexture = texture(url);
      return material;
    }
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
    // Opaque: vertex alpha would turn on blending.
    mesh.hasVertexAlpha = false;

    const key = JSON.stringify([
      preview.color,
      preview.shading,
      parts.map(p => [p.texture ?? '', p.color, p.roughness]),
    ]);
    if (materialKeys.get(id) !== key) {
      disposeMaterial(mesh);
      materialKeys.set(id, key);
      if (parts.length === 1) {
        mesh.material = newMaterial(`tool-preview:${id}`, preview, parts[0]);
      } else {
        const multi = new BABYLON.MultiMaterial(`tool-preview:${id}`, scene);
        parts.forEach((part, i) =>
          multi.subMaterials.push(newMaterial(`tool-preview:${id}:${i}`, preview, part)),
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

  const setCursor = (cursor: string | null) => {
    // On the parent, for the canvas to inherit: each Babylon scene, the axis helper's included,
    // clears the canvas's own on every pointer move.
    if (canvas?.parentElement) canvas.parentElement.style.cursor = cursor ?? '';
  };

  return {
    setCursor,
    capturePointer(on) {
      pointerCaptured = on;
    },
    onPointer(cb): Unsubscribe {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    onKey(cb): Unsubscribe {
      keyListeners.add(cb);
      return () => keyListeners.delete(cb);
    },
    setOverlay(id, shapes) {
      if (!shapes || shapes.length === 0) clearOverlay(id);
      else drawOverlay(id, shapes);
    },
    setPreviewMesh(id, preview) {
      if (preview) applyPreview(id, preview);
      else removePreview(id);
    },
    instancing: true,
    setInstances(id, set) {
      instances.set(id, set);
    },
    setEntitiesHidden(entities: Entity[], hidden: boolean) {
      for (const entity of entities) {
        context.getEntityOrNull(entity)?.setEnabled(!hidden);
      }
    },
    dispose() {
      pointerCaptured = false;
      setCursor(null);
      listeners.clear();
      scene.onPointerObservable.remove(pointerObserver);
      canvas?.removeEventListener('pointerleave', onLeave);
      canvas?.removeEventListener('pointerenter', onEnter);
      keyWindow?.removeEventListener('keydown', onKeyDown, true);
      keyWindow?.removeEventListener('keyup', onKeyUp, true);
      keyListeners.clear();
      for (const id of [...overlays.keys()]) clearOverlay(id);
      for (const id of [...previews.keys()]) removePreview(id);
      for (const t of textures.values()) t.dispose();
      textures.clear();
      instances.dispose();
    },
  };
}
