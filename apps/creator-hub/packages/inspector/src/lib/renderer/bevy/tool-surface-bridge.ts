import type { Entity } from '@dcl/ecs';

import {
  EDITOR_BUS_CHANNEL,
  EDITOR_MESH_VERSION,
  editorMeshBase64,
  encodeEditorMeshPut,
} from '@dcl/inspector-bevy-protocol';
import type {
  BusEnvelope,
  EditorMeshData,
  PageToScene,
  ToolOverlayLine,
} from '@dcl/inspector-bevy-protocol';
import type {
  RendererToolSurface,
  ToolKeyEvent,
  ToolPointerEvent,
  ToolPreviewMesh,
  Unsubscribe,
} from '../types';
import { dispatchToolKey } from '../tool-keys';

/**
 * Bevy's {@link RendererToolSurface}. The engine runs in an iframe and a scene there can
 * draw only primitives and model files, so the pieces split three ways:
 *  - pointer rays and lines: the editor agent (`agents/bevy/src/tool.ts`) streams the ray
 *    under the pointer and draws polylines as thin boxes, over the editor bus;
 *  - preview models and hiding: editor-only engine writes through the forward bridge;
 *  - raw preview meshes: the engine's editor-only `/editor_mesh` command, sent straight to
 *    its console (the wire format is in `@dcl/inspector-bevy-protocol`). An engine without
 *    it leaves `preview` at `model`: a tool then writes model files instead and
 *    `setPreviewMesh` does nothing. Each mesh id has at most one command in flight; a newer
 *    mesh waits and replaces any older one still waiting, so a slow engine drops frames
 *    rather than queueing them.
 * Buttons, modifiers and `pointerleave` come from the DOM (the engine iframe is
 * same-origin): a button release the engine missed would leave a stroke running.
 */

interface Channel {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface BevyToolSurfaceOptions {
  /** The forward bridge's editor-only writes; a getter, since an engine reboot replaces it. */
  forward: () => {
    setGltfOverride(entity: Entity, src: string | null): void;
    setToolHidden(entities: Entity[], hidden: boolean): void;
  } | null;
  /** Live modifier keys (the agent cannot read them). */
  modifiers: () => { shift: boolean; ctrl: boolean; alt: boolean };
  /** The engine iframe, for `pointerleave`. */
  iframe?: Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>;
  /** The engine's window, for its button presses (`retarget` after a reboot). */
  engineWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** The host's window: a release outside the viewport still ends a stroke. */
  hostWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** Test seam: the channel to use. Defaults to a real BroadcastChannel. */
  channel?: Channel;
  /** The engine console (a getter's worth: it follows a rebooted engine), for `/editor_mesh`. */
  console?: (cmd: string, args: string[]) => Promise<string>;
}

/** What `/editor_mesh put` draws for a preview mesh. */
export function editorMeshOf(mesh: ToolPreviewMesh): EditorMeshData {
  const parts = mesh.parts?.length
    ? mesh.parts.map(part => ({
        indices: part.indices,
        texture: part.texturePath,
        roughness: part.roughness ?? 1,
        color: part.color,
        doubleSided: part.doubleSided,
      }))
    : [{ indices: mesh.indices, roughness: 1 }];
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    colors: mesh.colors,
    uvs: mesh.uvs,
    color: mesh.color,
    lit: mesh.shading === 'lit',
    parts,
  };
}

export type BevyToolSurface = RendererToolSurface & {
  /** Re-send the pointer mode, overlays and meshes to a (re)booted agent and engine. */
  resend(): void;
  /** Listen to a rebooted engine's window. */
  retarget(engineWindow: Pick<Window, 'addEventListener' | 'removeEventListener'>): void;
  disconnect(): void;
};

/** How long the engine has to show a saved model before a live mesh gives way anyway. */
const MODEL_SHOWN_TIMEOUT_MS = 10_000;
/** How `/model_ready` says the model did not come: it could not load or ran out of time. */
const MODEL_NOT_SHOWN = /could not load|not shown in time/;

export function createBevyToolSurface(options: BevyToolSurfaceOptions): BevyToolSurface {
  const channel =
    options.channel ?? (new BroadcastChannel(EDITOR_BUS_CHANNEL) as unknown as Channel);
  const listeners = new Set<(event: ToolPointerEvent) => void>();
  const overlays = new Map<string, ToolOverlayLine[]>();
  const previewModels = new Map<Entity, string>();
  const hidden = new Set<Entity>();
  let capture = false;
  /** The latest ray the agent reported; a button event carries it. */
  let ray: ToolPointerEvent['ray'] | null = null;
  /** Buttons pressed over the viewport, so a release elsewhere still reaches the tool. */
  const pressed = new Set<number>();

  // Live meshes: whether the engine draws them, the last mesh of each id, and the command
  // in flight and the one waiting for each id.
  let liveMesh: 'unknown' | 'yes' | 'no' = 'unknown';
  const meshes = new Map<string, ToolPreviewMesh>();
  const inFlight = new Set<string>();
  const waiting = new Map<string, ToolPreviewMesh | null>();
  const probe = () => {
    if (!options.console) {
      liveMesh = 'no';
      return Promise.resolve();
    }
    return options
      .console('editor_mesh', ['version'])
      .then(reply => {
        liveMesh = reply.includes(`editor_mesh ${EDITOR_MESH_VERSION}`) ? 'yes' : 'no';
      })
      .catch(() => {
        liveMesh = 'no';
      });
  };
  const sendMesh = (id: string, mesh: ToolPreviewMesh | null) => {
    if (inFlight.has(id)) {
      waiting.set(id, mesh);
      return;
    }
    let args: string[];
    if (mesh) {
      const data = editorMeshOf(mesh);
      let payload: string;
      try {
        payload = editorMeshBase64(encodeEditorMeshPut(data));
      } catch {
        return;
      }
      args = ['put', id, payload];
    } else {
      args = ['remove', id];
    }
    inFlight.add(id);
    void options.console!('editor_mesh', args)
      .catch(() => {})
      .finally(() => {
        inFlight.delete(id);
        if (!waiting.has(id)) return;
        const next = waiting.get(id)!;
        waiting.delete(id);
        sendMesh(id, next);
      });
  };
  const putAll = () => {
    if (liveMesh === 'yes') for (const [id, mesh] of meshes) sendMesh(id, mesh);
  };
  void probe().then(putAll);

  const post = (msg: PageToScene) => {
    const envelope: BusEnvelope = { to: 'scene', msg };
    channel.postMessage(envelope);
  };
  const postPointerMode = () =>
    post({ kind: 'set-tool-pointer', capture, stream: listeners.size > 0 });

  const emit = (event: ToolPointerEvent) => {
    for (const listener of listeners) listener(event);
  };

  channel.onmessage = ({ data }) => {
    const env = data as Partial<BusEnvelope> | null;
    if (!env || env.to !== 'page' || !env.msg) return;
    const msg = env.msg;
    if (msg.kind !== 'tool-ray') return;
    ray = { origin: { ...msg.origin }, direction: { ...msg.direction } };
    emit({ phase: 'move', ray, button: -1, modifiers: options.modifiers() });
  };

  const NO_RAY: ToolPointerEvent['ray'] = {
    origin: { x: 0, y: 0, z: 0 },
    direction: { x: 0, y: -1, z: 0 },
  };
  const onDown = (event: Event) => {
    const { button } = event as MouseEvent;
    if (listeners.size === 0 || !ray) return;
    pressed.add(button);
    emit({ phase: 'down', ray, button, modifiers: options.modifiers() });
  };
  const onUp = (event: Event) => {
    const { button } = event as MouseEvent;
    if (!pressed.delete(button)) return;
    emit({ phase: 'up', ray: ray ?? NO_RAY, button, modifiers: options.modifiers() });
  };
  const onCancel = () => {
    for (const button of [...pressed]) onUp({ button } as unknown as Event);
  };
  const onLeave = () => {
    ray = null;
    emit({ phase: 'leave', ray: NO_RAY, button: -1, modifiers: options.modifiers() });
  };

  const keyListeners = new Set<(event: ToolKeyEvent) => boolean | void>();
  // The engine window has the keyboard while the pointer is over the viewport.
  const onKey = (event: Event) => {
    if (keyListeners.size > 0) dispatchToolKey(keyListeners, event as KeyboardEvent);
  };

  let engineWindow = options.engineWindow;
  const listenEngine = (on: boolean) => {
    const method = on ? 'addEventListener' : 'removeEventListener';
    engineWindow?.[method]('keydown', onKey, true);
    engineWindow?.[method]('pointerdown', onDown, true);
    engineWindow?.[method]('pointerup', onUp, true);
    engineWindow?.[method]('pointercancel', onCancel, true);
    engineWindow?.[method]('blur', onCancel);
  };
  listenEngine(true);
  options.hostWindow?.addEventListener('pointerup', onUp, true);
  options.iframe?.addEventListener('pointerleave', onLeave);

  return {
    get preview() {
      return liveMesh === 'yes' ? 'mesh' : 'model';
    },
    // The engine loads a committed chunk's model file from the scene folder, then its
    // textures: slower than Babylon's in-memory swap.
    modelSwapMs: 1500,
    whenModelShown(entity, src) {
      if (!options.console) return Promise.resolve('unsupported');
      return options
        .console('model_ready', [String(entity), src, String(MODEL_SHOWN_TIMEOUT_MS)])
        .then(
          () => 'shown' as const,
          // An engine without the command refuses it in other words: wait the usual swap.
          (error: unknown) => (MODEL_NOT_SHOWN.test(String(error)) ? 'failed' : 'unsupported'),
        );
    },
    capturePointer(on) {
      capture = on;
      postPointerMode();
    },
    onPointer(cb): Unsubscribe {
      listeners.add(cb);
      if (listeners.size === 1) postPointerMode();
      return () => {
        if (listeners.delete(cb) && listeners.size === 0) postPointerMode();
      };
    },
    onKey(cb): Unsubscribe {
      keyListeners.add(cb);
      return () => keyListeners.delete(cb);
    },
    setOverlay(id, shapes) {
      const lines: ToolOverlayLine[] = (shapes ?? []).map(shape => {
        if (shape.kind === 'polyline') {
          return {
            points: shape.points.map(p => ({ x: p.x, y: p.y, z: p.z })),
            color: shape.color,
          };
        }
        const points = [];
        const segments = 48;
        for (let i = 0; i <= segments; i++) {
          const angle = (i / segments) * Math.PI * 2;
          points.push({
            x: shape.center.x + Math.cos(angle) * shape.radius,
            y: shape.center.y,
            z: shape.center.z + Math.sin(angle) * shape.radius,
          });
        }
        return { points, color: shape.color };
      });
      if (lines.length === 0) {
        if (!overlays.delete(id)) return;
      } else {
        overlays.set(id, lines);
      }
      post({ kind: 'set-tool-overlay', id, lines });
    },
    setPreviewMesh(id, mesh) {
      if (mesh) meshes.set(id, mesh);
      else if (!meshes.delete(id)) return;
      if (liveMesh === 'yes') sendMesh(id, mesh);
    },
    setPreviewModel(entity, src) {
      if (src === null) previewModels.delete(entity);
      else previewModels.set(entity, src);
      options.forward()?.setGltfOverride(entity, src);
    },
    setEntitiesHidden(entities, hide) {
      for (const entity of entities) {
        if (hide) hidden.add(entity);
        else hidden.delete(entity);
      }
      options.forward()?.setToolHidden(entities, hide);
    },
    retarget(next) {
      listenEngine(false);
      engineWindow = next;
      listenEngine(true);
      pressed.clear();
      ray = null;
    },
    resend() {
      postPointerMode();
      for (const [id, lines] of overlays) post({ kind: 'set-tool-overlay', id, lines });
      const forward = options.forward();
      for (const [entity, src] of previewModels) forward?.setGltfOverride(entity, src);
      forward?.setToolHidden([...hidden], true);
      // A rebooted engine holds no meshes, and may be another build.
      void probe().then(putAll);
    },
    disconnect() {
      capture = false;
      listeners.clear();
      keyListeners.clear();
      postPointerMode();
      for (const id of overlays.keys()) post({ kind: 'set-tool-overlay', id, lines: [] });
      overlays.clear();
      if (liveMesh === 'yes') for (const id of meshes.keys()) sendMesh(id, null);
      meshes.clear();
      options.iframe?.removeEventListener('pointerleave', onLeave);
      options.hostWindow?.removeEventListener('pointerup', onUp, true);
      listenEngine(false);
      channel.onmessage = null;
      channel.close();
    },
  };
}
