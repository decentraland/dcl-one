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

export function createBabylonToolSurface(
  context: SceneContext,
  getCamera: () => BABYLON.Camera,
): RendererToolSurface & { dispose(): void } {
  const scene = context.scene;
  const listeners = new Set<(event: ToolPointerEvent) => void>();
  const overlays = new Map<string, BABYLON.Mesh[]>();
  const previews = new Map<string, BABYLON.Mesh>();
  let previewMaterial: BABYLON.StandardMaterial | null = null;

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

  const material = () => {
    if (!previewMaterial) {
      previewMaterial = new BABYLON.StandardMaterial('tool-preview', scene);
      previewMaterial.backFaceCulling = false;
      previewMaterial.specularColor = BABYLON.Color3.Black();
    }
    return previewMaterial;
  };

  const applyPreview = (id: string, preview: ToolPreviewMesh) => {
    let mesh = previews.get(id);
    if (!mesh) {
      mesh = new BABYLON.Mesh(`tool-preview:${id}`, scene);
      mesh.isPickable = false;
      const own = material().clone(`tool-preview:${id}`);
      mesh.material = own;
      previews.set(id, mesh);
    }
    const data = new BABYLON.VertexData();
    data.positions = preview.positions;
    data.indices = preview.indices;
    if (preview.normals) {
      data.normals = preview.normals;
    } else {
      const normals: number[] = [];
      BABYLON.VertexData.ComputeNormals(preview.positions, preview.indices, normals);
      data.normals = normals;
    }
    data.applyToMesh(mesh, true);
    const own = mesh.material as BABYLON.StandardMaterial;
    own.diffuseColor = new BABYLON.Color3(preview.color[0], preview.color[1], preview.color[2]);
    own.alpha = preview.color[3];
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
      if (!preview) {
        const mesh = previews.get(id);
        mesh?.material?.dispose();
        mesh?.dispose();
        previews.delete(id);
        return;
      }
      applyPreview(id, preview);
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
      for (const mesh of previews.values()) {
        mesh.material?.dispose();
        mesh.dispose();
      }
      previews.clear();
      previewMaterial?.dispose();
      previewMaterial = null;
    },
  };
}
