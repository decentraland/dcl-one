import type { Entity } from '@dcl/ecs';

import {
  EDITOR_BUS_CHANNEL,
  EDITOR_INSTANCES_VERSION,
  EDITOR_INSTANCES_WAIT_VERSION,
  EDITOR_MESH_VERSION,
  editorMeshBase64,
  encodeEditorInstancesPatch,
  encodeEditorInstancesPut,
  encodeEditorMeshPut,
} from '@dcl/inspector-bevy-protocol';
import type {
  BusEnvelope,
  EditorMeshData,
  PageToScene,
  ToolOverlayLine,
} from '@dcl/inspector-bevy-protocol';
import type {
  RendererEditorCamera,
  RendererToolSurface,
  ToolKeyEvent,
  ToolPointerEvent,
  ToolInstanceSet,
  ToolPreviewMesh,
  ToolTransform,
  Unsubscribe,
} from '../types';
import { dispatchToolKey } from '../tool-keys';
import { isEngineKeyCopy } from './input-focus-bridge';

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
 *  - copies of a model: the engine's editor-only `/editor_instances` command. Each id keeps
 *    what the engine was last sent; a newer set goes as a patch of the copies that changed,
 *    after the command in flight, so a fast stroke sends only its latest state.
 * Buttons, modifiers and `pointerleave` come from the DOM (the engine iframe is
 * same-origin): a button release the engine missed would leave a stroke running.
 *
 * While the user edits with the free camera, or a tool works in the viewport, the camera
 * turns only while the right button is held: the engine would also lock the cursor and keep
 * turning after a quick right click, and every click beside the viewport would go to it. The
 * bridge tells the agent whether a lock is allowed, and the agent turns off any other lock.
 * When a lock stops being allowed, the bridge also drops the browser's pointer lock. That
 * happens when such editing starts, and when a held right button is let go or its hold ends
 * early: on Esc, when the pointer leaves the viewport, or when the engine or the app loses
 * focus. Without a held button those three change nothing. The player camera and a running
 * scene keep the engine's own rules.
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
    reloadModel?(entity: Entity, src: string): void;
  } | null;
  /** Modifier keys (the agent cannot read them); for Shift and Ctrl, only until the engine's
   * own pointer or key events say. */
  modifiers: () => { shift: boolean; ctrl: boolean; alt: boolean };
  /** Whether the editor's free camera is on, or the player's. */
  editorCamera: Pick<RendererEditorCamera, 'getMode' | 'onModeChange'>;
  /** The engine iframe, for `pointerleave`. */
  iframe?: Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>;
  /** The engine's window, for its button presses (`retarget` after a reboot). */
  engineWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** The host's window: a release outside the viewport still ends a stroke. */
  hostWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'> & {
    document?: Pick<Document, 'activeElement' | 'hasFocus'>;
  };
  /** Test seam: the channel to use. Defaults to a real BroadcastChannel. */
  channel?: Channel;
  /** The engine console (a getter's worth: it follows a rebooted engine), for `/editor_mesh`. */
  console?: (cmd: string, args: string[]) => Promise<string>;
  /**
   * What holds the engine's canvas (a getter's worth: it follows a rebooted engine). A tool's
   * cursor goes there: the canvas inherits it, and the engine still hides the cursor on the
   * canvas itself while the camera turns.
   */
  canvasParent?: () => Pick<HTMLElement, 'style'> | null | undefined;
  /** Ends the browser's pointer lock in the engine page, so the cursor shows again. */
  releasePointerLock?: () => void;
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
  /**
   * While the scene preview runs, the tool's overlays (brush ring, guides) hide and the
   * pointer goes to the scene, as the gizmo does; they come back when editing resumes.
   */
  setSuspended(suspended: boolean): void;
  /** Takes the tool's lines and handles away for a picture. What stands for a model stays. */
  setMarksVisible(visible: boolean): void;
  /** Listen to a rebooted engine's window. */
  retarget(engineWindow: Pick<Window, 'addEventListener' | 'removeEventListener'>): void;
  disconnect(): void;
};

/** How soon after a set is put the bridge asks whether its model loaded, and again while it loads. */
const INSTANCES_CHECK_MS = 250;
/** How long one `wait` holds before the bridge asks again (the engine caps it at 30 s). */
const INSTANCES_WAIT_MS = 10_000;
/** The first wait before a model that failed to load is tried again; it doubles up to the next. */
const INSTANCES_RETRY_MS = 500;
const INSTANCES_RETRY_MAX_MS = 4_000;
/** How long a model may keep failing before the bridge stops trying it again. */
const INSTANCES_GIVE_UP_MS = 60_000;

/**
 * How long the engine has to show a saved model, before the bridge loads it again from its file
 * and waits once more. An engine without decentraland/dcl-one#4815 never shows a model whose
 * `src` changed while the previous one was loaded but not yet spawned; loading it again does.
 */
const MODEL_SHOWN_FIRST_MS = 5_000;
/** The waits after each reload, after the last of which a live mesh gives way anyway. */
const MODEL_SHOWN_TIMEOUT_MS = 10_000;
/**
 * How many times a model that is late or could not load is loaded again. A file the engine read
 * while it was still being written fails to load, and the engine keeps that failure until the
 * model is taken off and set again; on Windows that happens to large terrain files often.
 */
const MODEL_RELOADS = 3;
/** The pause before loading again a model that could not load, doubled each time. */
const MODEL_FAILED_RETRY_MS = 500;
/** How `/model_ready` says the model did not come: it could not load or ran out of time. */
const MODEL_NOT_SHOWN = /could not load|not shown in time/;

/** The mouse button that turns the camera while held. */
const CAMERA_BUTTON = 2;
/** Each button's bit in `MouseEvent.buttons`, by its `MouseEvent.button` number. */
const BUTTON_BITS = [1, 4, 2, 8, 16];

const sameTransform = (a: ToolTransform, b: ToolTransform) =>
  a.position.x === b.position.x &&
  a.position.y === b.position.y &&
  a.position.z === b.position.z &&
  a.rotation.x === b.rotation.x &&
  a.rotation.y === b.rotation.y &&
  a.rotation.z === b.rotation.z &&
  a.rotation.w === b.rotation.w &&
  a.scale.x === b.scale.x &&
  a.scale.y === b.scale.y &&
  a.scale.z === b.scale.z;

const copyTransform = (t: ToolTransform): ToolTransform => ({
  position: { x: t.position.x, y: t.position.y, z: t.position.z },
  rotation: { x: t.rotation.x, y: t.rotation.y, z: t.rotation.z, w: t.rotation.w },
  scale: { x: t.scale.x, y: t.scale.y, z: t.scale.z },
});

/**
 * The `/editor_instances` arguments that take the engine from `sent` to `next`, or null when
 * nothing changed. A change touching more copies than the set holds goes as a whole `put`.
 */
export function instancesCommand(
  id: string,
  sent: ToolInstanceSet | undefined,
  next: ToolInstanceSet | null,
): string[] | null {
  if (!next) return sent ? ['remove', id] : null;
  if (!sent || sent.src !== next.src) {
    return ['put', id, editorMeshBase64(encodeEditorInstancesPut(next.src, next.instances))];
  }
  const set = new Map<number, ToolTransform>();
  for (const [key, t] of next.instances) {
    const before = sent.instances.get(key);
    if (!before || !sameTransform(before, t)) set.set(key, t);
  }
  const drop: number[] = [];
  for (const key of sent.instances.keys()) if (!next.instances.has(key)) drop.push(key);
  if (set.size === 0 && drop.length === 0) return null;
  if (set.size + drop.length >= next.instances.size) {
    return ['put', id, editorMeshBase64(encodeEditorInstancesPut(next.src, next.instances))];
  }
  return ['patch', id, editorMeshBase64(encodeEditorInstancesPatch(set, drop))];
}

export function createBevyToolSurface(options: BevyToolSurfaceOptions): BevyToolSurface {
  const channel =
    options.channel ?? (new BroadcastChannel(EDITOR_BUS_CHANNEL) as unknown as Channel);
  const listeners = new Set<(event: ToolPointerEvent) => void>();
  const overlays = new Map<string, ToolOverlayLine[]>();
  const previewModels = new Map<Entity, string>();
  const hidden = new Set<Entity>();
  let capture = false;
  let suspended = false;
  let connected = true;
  /** The latest ray the agent reported; a button event carries it. */
  let ray: ToolPointerEvent['ray'] | null = null;
  /** Buttons pressed over the viewport, so a release elsewhere still reaches the tool. */
  const pressed = new Set<number>();
  let cursor: string | null = null;
  const showCursor = () => {
    const parent = options.canvasParent?.();
    if (parent) parent.style.cursor = suspended ? '' : (cursor ?? '');
  };
  /** Whether the camera button (right) is held over the viewport. */
  let cameraHeld = false;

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
  let areMarksVisible = true;
  const isShown = (mesh: ToolPreviewMesh) => areMarksVisible || mesh.shading !== 'unlit';
  const putAll = () => {
    if (liveMesh !== 'yes') return;
    for (const [id, mesh] of meshes) if (isShown(mesh)) sendMesh(id, mesh);
  };
  void probe().then(putAll);

  // Copies of models: whether the engine draws them, the latest set of each id, what the
  // engine was last sent, and the ids with a command in flight.
  let liveInstances: 'unknown' | 'yes' | 'no' = 'unknown';
  /** Whether the engine answers `wait` (version 2) instead of being polled with `state`. */
  let instancesWait = false;
  const instanceSets = new Map<string, ToolInstanceSet>();
  const instancesSent = new Map<string, ToolInstanceSet>();
  const instancesInFlight = new Set<string>();
  const instancesStale = new Set<string>();
  const probeInstances = () => {
    if (!options.console) {
      liveInstances = 'no';
      return Promise.resolve();
    }
    return options
      .console('editor_instances', ['version'])
      .then(reply => {
        const version = Number(/editor_instances (\d+)/.exec(reply)?.[1] ?? 0);
        liveInstances = version >= EDITOR_INSTANCES_VERSION ? 'yes' : 'no';
        instancesWait = version >= EDITOR_INSTANCES_WAIT_VERSION;
      })
      .catch(() => {
        liveInstances = 'no';
      });
  };
  // Models being watched until they load. A model file the scene gained a moment ago (one just
  // imported for the scatter brush) is not in the engine's list of the scene's files, so its
  // load fails and would leave its sets empty for good. On a failure the engine reads the list
  // again (`/scene_content`) and the model is loaded again, with every copy its sets hold.
  const watchedModels = new Map<
    string,
    { since: number; delay: number; timer: ReturnType<typeof setTimeout> | null }
  >();
  const scheduleCheck = (src: string, ms: number) => {
    const watch = watchedModels.get(src);
    if (watch) watch.timer = setTimeout(() => void checkModel(src), ms);
  };
  const watchModel = (src: string) => {
    if (watchedModels.has(src)) return;
    watchedModels.set(src, { since: Date.now(), delay: INSTANCES_RETRY_MS, timer: null });
    scheduleCheck(src, INSTANCES_CHECK_MS);
  };
  const checkModel = async (src: string) => {
    const watch = watchedModels.get(src);
    if (!watch) return;
    watch.timer = null;
    const ids = () => [...instanceSets].filter(([, set]) => set.src === src).map(([id]) => id);
    const id = ids().find(i => instancesSent.get(i)?.src === src);
    let state = '';
    try {
      if (id && instancesWait) {
        // Answered once the model has loaded or failed; a timeout reads as still loading.
        state = await options.console!('editor_instances', [
          'wait',
          id,
          String(INSTANCES_WAIT_MS),
        ]).catch((e: unknown) => {
          if (String(e).includes('not ready in time')) return 'loading';
          throw e;
        });
      } else if (id) {
        state = await options.console!('editor_instances', ['state', id]);
      }
    } catch {
      // the set went meanwhile
    }
    if (watchedModels.get(src) !== watch) return;
    if (state === 'loading') return scheduleCheck(src, instancesWait ? 0 : INSTANCES_CHECK_MS);
    if (!state.startsWith('failed') || Date.now() - watch.since > INSTANCES_GIVE_UP_MS) {
      watchedModels.delete(src);
      return;
    }
    await options.console!('scene_content', []).catch(() => '');
    // The engine keeps a failed model while any set holds it, so every set of it goes first.
    const again = ids();
    await Promise.all(
      again.map(i => options.console!('editor_instances', ['remove', i]).catch(() => '')),
    );
    for (const i of again) {
      instancesSent.delete(i);
      sendInstances(i);
    }
    scheduleCheck(src, watch.delay);
    watch.delay = Math.min(watch.delay * 2, INSTANCES_RETRY_MAX_MS);
  };

  const sendInstances = (id: string) => {
    if (instancesInFlight.has(id)) {
      instancesStale.add(id);
      return;
    }
    const next = instanceSets.get(id) ?? null;
    let args: string[] | null;
    try {
      args = instancesCommand(id, instancesSent.get(id), next);
    } catch {
      return; // over the engine's limits: the copies stay as they were
    }
    if (!args) return;
    const op = args[0];
    const sending: ToolInstanceSet | null = next && {
      src: next.src,
      instances: new Map([...next.instances].map(([key, t]) => [key, copyTransform(t)])),
    };
    instancesInFlight.add(id);
    void options.console!('editor_instances', args)
      .then(
        () => {
          if (sending) instancesSent.set(id, sending);
          else instancesSent.delete(id);
          if (sending && op === 'put') watchModel(sending.src);
        },
        // The engine lost the set (a reboot) or refused the change: send it whole next.
        () => instancesSent.delete(id),
      )
      .finally(() => {
        instancesInFlight.delete(id);
        if (instancesStale.delete(id) || !instancesSent.has(id)) {
          if (instanceSets.has(id) || instancesSent.has(id)) sendInstances(id);
        }
      });
  };
  const putAllInstances = () => {
    if (liveInstances === 'yes') for (const id of instanceSets.keys()) sendInstances(id);
  };
  void probeInstances().then(putAllInstances);

  const post = (msg: PageToScene) => {
    const envelope: BusEnvelope = { to: 'scene', msg };
    channel.postMessage(envelope);
  };
  /** Whether the engine may lock the mouse to turn the camera, as the agent was last told. */
  let lockAllowed = true;
  /** Call after anything the rule reads has changed. */
  const syncCameraLock = () => {
    const freeCamera = options.editorCamera.getMode() === 'free';
    const editing = connected && !suspended && (freeCamera || capture || listeners.size > 0);
    const allowed = cameraHeld || !editing;
    if (allowed === lockAllowed) return;
    lockAllowed = allowed;
    post({ kind: 'set-camera-lock-allowed', allowed });
    if (!allowed) options.releasePointerLock?.();
  };
  const setCameraHeld = (held: boolean) => {
    cameraHeld = held;
    syncCameraLock();
  };
  const postPointerMode = () => {
    post({
      kind: 'set-tool-pointer',
      capture: capture && !suspended,
      stream: listeners.size > 0 && !suspended,
    });
    syncCameraLock();
  };

  const emit = (event: ToolPointerEvent) => {
    for (const listener of listeners) listener(event);
  };

  channel.onmessage = ({ data }) => {
    const env = data as Partial<BusEnvelope> | null;
    if (!env || env.to !== 'page' || !env.msg) return;
    const msg = env.msg;
    if (msg.kind !== 'tool-ray') return;
    ray = { origin: { ...msg.origin }, direction: { ...msg.direction } };
    const downs = [...waitingDown];
    waitingDown.clear();
    for (const button of downs) emit({ phase: 'down', ray, button, modifiers: modifiersNow() });
    emit({ phase: 'move', ray, button: -1, modifiers: modifiersNow() });
  };

  // Shift and Ctrl as the engine's latest pointer or key event had them. A key state kept
  // from presses and releases alone stays held after a release it never saw, and Shift
  // then turns every Paint stroke into Grass; each pointer event carries the truth.
  let held: { shift: boolean; ctrl: boolean } | null = null;
  const noteHeld = (event: Event) => {
    const e = event as MouseEvent;
    if (typeof e.shiftKey !== 'boolean') return;
    held = { shift: e.shiftKey, ctrl: !!(e.ctrlKey || e.metaKey) };
  };
  const modifiersNow = (): ToolPointerEvent['modifiers'] => {
    const live = options.modifiers();
    return held ? { ...live, ...held } : live;
  };

  const NO_RAY: ToolPointerEvent['ray'] = {
    origin: { x: 0, y: 0, z: 0 },
    direction: { x: 0, y: -1, z: 0 },
  };
  // A press that comes as the pointer enters the viewport, before the agent's first ray,
  // waits for that ray rather than being lost with its whole stroke.
  const waitingDown = new Set<number>();
  const onDown = (event: Event) => {
    const { button } = event as MouseEvent;
    noteHeld(event);
    if (button === CAMERA_BUTTON) setCameraHeld(true);
    if (listeners.size === 0) return;
    pressed.add(button);
    if (!ray) {
      waitingDown.add(button);
      return;
    }
    emit({ phase: 'down', ray, button, modifiers: modifiersNow() });
  };
  const onUp = (event: Event) => {
    const { button } = event as MouseEvent;
    if (button === CAMERA_BUTTON) setCameraHeld(false);
    if (!pressed.delete(button)) return;
    if (waitingDown.delete(button)) return;
    emit({ phase: 'up', ray: ray ?? NO_RAY, button, modifiers: modifiersNow() });
  };
  // With another mouse button down, the browser reports a press or a release as a move that
  // names the button. Plain moves name none, so they do not bring back a hold that Esc ended.
  const onMove = (event: Event) => {
    const { button, buttons } = event as MouseEvent;
    noteHeld(event);
    const bit = BUTTON_BITS[button];
    if (!bit) return;
    if (buttons & bit) onDown(event);
    else onUp(event);
  };
  const onCancel = () => {
    if (!pressed.has(CAMERA_BUTTON)) setCameraHeld(false);
    for (const button of [...pressed]) onUp({ button } as unknown as Event);
  };
  // A click from the panels into the viewport moves the focus into the engine's frame, which
  // blurs the host window too: only a focus that left the app cancels the press.
  const onHostBlur = () => {
    const doc = options.hostWindow?.document;
    if (doc?.activeElement?.tagName === 'IFRAME' || doc?.hasFocus?.()) return;
    onCancel();
  };
  const onLeave = () => {
    setCameraHeld(false);
    waitingDown.clear();
    ray = null;
    emit({ phase: 'leave', ray: NO_RAY, button: -1, modifiers: modifiersNow() });
  };

  const keyListeners = new Set<(event: ToolKeyEvent) => boolean | void>();
  const onKey = (event: Event) => {
    noteHeld(event);
    const key = event as KeyboardEvent;
    const endsHold = cameraHeld && key.type === 'keydown' && key.key === 'Escape';
    if (endsHold) setCameraHeld(false);
    // An Escape that ended a hold counts as used, so the same press doesn't close the tool too.
    if (keyListeners.size > 0) dispatchToolKey([...keyListeners, () => endsHold], key);
  };

  // After a click on a panel the host window still has the keyboard while the creator points at
  // the viewport. A release always reaches the tool, so a key held there can't stay held.
  const onHostKey = (event: Event) => {
    if (isEngineKeyCopy(event)) return;
    if (ray || event.type === 'keyup') onKey(event);
  };

  let engineWindow = options.engineWindow;
  const listenEngine = (on: boolean) => {
    const method = on ? 'addEventListener' : 'removeEventListener';
    engineWindow?.[method]('keydown', onKey, true);
    engineWindow?.[method]('keyup', onKey, true);
    engineWindow?.[method]('pointermove', onMove, true);
    engineWindow?.[method]('pointerdown', onDown, true);
    engineWindow?.[method]('pointerup', onUp, true);
    engineWindow?.[method]('pointercancel', onCancel, true);
    engineWindow?.[method]('blur', onCancel);
  };
  listenEngine(true);
  options.hostWindow?.addEventListener('pointerup', onUp, true);
  options.hostWindow?.addEventListener('blur', onHostBlur);
  options.hostWindow?.addEventListener('keydown', onHostKey, true);
  options.hostWindow?.addEventListener('keyup', onHostKey, true);
  options.iframe?.addEventListener('pointerleave', onLeave);
  const offCameraMode = options.editorCamera.onModeChange(syncCameraLock);
  syncCameraLock();

  return {
    get preview() {
      return liveMesh === 'yes' ? 'mesh' : 'model';
    },
    // The engine loads a committed chunk's model file from the scene folder, then its
    // textures: slower than Babylon's in-memory swap.
    modelSwapMs: 1500,
    async whenModelShown(entity, src) {
      const console = options.console;
      if (!console) return 'unsupported';
      const wait = (ms: number) =>
        console('model_ready', [String(entity), src, String(ms)]).then(
          () => 'shown' as const,
          // An engine without the command refuses it in other words: wait the usual swap.
          (error: unknown) => {
            const text = String(error);
            if (!MODEL_NOT_SHOWN.test(text)) return 'unsupported' as const;
            return /not shown in time/.test(text) ? ('late' as const) : ('failed' as const);
          },
        );
      let result = await wait(MODEL_SHOWN_FIRST_MS);
      for (let reload = 0; reload < MODEL_RELOADS; reload++) {
        if (result !== 'late' && result !== 'failed') return result;
        const forward = options.forward();
        if (!forward?.reloadModel) return 'failed';
        if (result === 'failed') {
          await new Promise(resolve => setTimeout(resolve, MODEL_FAILED_RETRY_MS * 2 ** reload));
        }
        forward.reloadModel(entity, src);
        result = await wait(MODEL_SHOWN_TIMEOUT_MS);
      }
      return result === 'late' ? 'failed' : result;
    },
    setCursor(next) {
      cursor = next;
      showCursor();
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
      if (!suspended) post({ kind: 'set-tool-overlay', id, lines });
    },
    setPreviewMesh(id, mesh) {
      if (mesh) meshes.set(id, mesh);
      else if (!meshes.delete(id)) return;
      if (liveMesh === 'yes') sendMesh(id, mesh && isShown(mesh) ? mesh : null);
    },
    get instancing() {
      return liveInstances === 'yes';
    },
    setInstances(id, set) {
      if (set) instanceSets.set(id, set);
      else if (!instanceSets.delete(id)) return;
      if (liveInstances === 'yes') sendInstances(id);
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
      waitingDown.clear();
      setCameraHeld(false);
      ray = null;
      held = null;
    },
    setSuspended(next) {
      if (suspended === next) return;
      suspended = next;
      showCursor();
      postPointerMode();
      for (const [id, lines] of overlays) {
        post({ kind: 'set-tool-overlay', id, lines: suspended ? [] : lines });
      }
    },
    setMarksVisible(visible) {
      areMarksVisible = visible;
      if (liveMesh !== 'yes') return;
      for (const [id, mesh] of meshes) {
        if (mesh.shading === 'unlit') sendMesh(id, visible ? mesh : null);
      }
    },
    resend() {
      showCursor();
      postPointerMode();
      post({ kind: 'set-camera-lock-allowed', allowed: lockAllowed });
      if (!suspended) {
        for (const [id, lines] of overlays) post({ kind: 'set-tool-overlay', id, lines });
      }
      const forward = options.forward();
      for (const [entity, src] of previewModels) forward?.setGltfOverride(entity, src);
      forward?.setToolHidden([...hidden], true);
      // A rebooted engine holds no meshes, and may be another build.
      void probe().then(putAll);
      instancesSent.clear();
      void probeInstances().then(putAllInstances);
    },
    disconnect() {
      capture = false;
      cursor = null;
      showCursor();
      connected = false;
      offCameraMode();
      listeners.clear();
      keyListeners.clear();
      postPointerMode();
      for (const id of overlays.keys()) post({ kind: 'set-tool-overlay', id, lines: [] });
      overlays.clear();
      if (liveMesh === 'yes') for (const id of meshes.keys()) sendMesh(id, null);
      meshes.clear();
      instanceSets.clear();
      for (const watch of watchedModels.values()) if (watch.timer) clearTimeout(watch.timer);
      watchedModels.clear();
      if (liveInstances === 'yes') for (const id of [...instancesSent.keys()]) sendInstances(id);
      options.iframe?.removeEventListener('pointerleave', onLeave);
      options.hostWindow?.removeEventListener('pointerup', onUp, true);
      options.hostWindow?.removeEventListener('blur', onHostBlur);
      options.hostWindow?.removeEventListener('keydown', onHostKey, true);
      options.hostWindow?.removeEventListener('keyup', onHostKey, true);
      listenEngine(false);
      channel.onmessage = null;
      channel.close();
    },
  };
}
