import { EDITOR_BUS_CHANNEL } from '@dcl/inspector-bevy-protocol';
import type { AgentToPage, BusCamera, BusEnvelope } from '@dcl/inspector-bevy-protocol';

import type { Emitter } from '../../utils/emitter';
import type { SelectionMode } from '../../sdk/operations/update-selected-entities';
import type { RendererEvents } from '../types';
import type { EntityHulls } from './entity-hulls';
import { isHullInArea } from './screen-area';
import type { ScreenArea } from './screen-area';

/**
 * Area selection: dragging with the left button over the viewport draws a rectangle and
 * selects every item it touches. Shift adds to the selection and Ctrl/Cmd takes away
 * from it.
 *
 * The pointer is read here, from the same-origin engine window: the engine stops reporting
 * it to the editor agent once it leaves the viewport. The agent only tells a press on a
 * gizmo handle, which is a gizmo drag, from any other (`area-press`), and sends the camera
 * on release (`area-release`).
 */

/** How far the pointer moves, in CSS pixels, before a press is a drag and not a click. */
const DRAG_THRESHOLD_PX = 5;

interface Channel {
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface AreaSelectBridgeOptions {
  events: Emitter<RendererEvents>;
  engineWindow: Window;
  /** Viewport container the engine iframe fills; the rectangle overlays it. */
  container: HTMLElement;
  hulls: Pick<EntityHulls, 'preload' | 'read'>;
  /** Whether a drag may select: the user is editing, with the free camera. */
  isEnabled(): boolean;
  /** Test seam: the channel to listen on. Defaults to a real BroadcastChannel. */
  channel?: Channel;
}

export interface AreaSelectBridge {
  /**
   * Whether the latest left-button press became a drag. True until the next press, since
   * the agent reports what was under the press only after its release.
   */
  isDrag(): boolean;
  disconnect(): void;
}

type ScreenPoint = { x: number; y: number };

interface Gesture {
  start: ScreenPoint;
  end: ScreenPoint;
  /** The agent confirmed that the press grabbed no gizmo handle. */
  confirmed: boolean;
  dragged: boolean;
  cancelled: boolean;
  /** Set on release. */
  mode: SelectionMode | null;
}

function isCamera(value: unknown): value is BusCamera {
  const { position, rotation, fovY } = (value ?? {}) as Partial<BusCamera>;
  return [
    position?.x,
    position?.y,
    position?.z,
    rotation?.x,
    rotation?.y,
    rotation?.z,
    rotation?.w,
    fovY,
  ].every(Number.isFinite);
}

function toAreaMsg(
  data: unknown,
): Extract<AgentToPage, { kind: 'area-press' | 'area-release' }> | null {
  const env = data as Partial<BusEnvelope> | null;
  if (env?.to !== 'page') return null;
  const msg = env.msg as AgentToPage | undefined;
  if (msg?.kind === 'area-press') return msg;
  return msg?.kind === 'area-release' && isCamera(msg.camera) ? msg : null;
}

function selectionMode(event: PointerEvent): SelectionMode {
  if (event.ctrlKey || event.metaKey) return 'remove';
  return event.shiftKey ? 'add' : 'replace';
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function createAreaSelectBridge(options: AreaSelectBridgeOptions): AreaSelectBridge {
  const { events, engineWindow, container, hulls, isEnabled } = options;
  const channel =
    options.channel ?? (new BroadcastChannel(EDITOR_BUS_CHANNEL) as unknown as Channel);

  let gesture: Gesture | null = null;

  const rectangle = document.createElement('div');
  rectangle.className = 'BevyAreaSelect';
  rectangle.style.cssText = [
    'position:absolute',
    'display:none',
    'box-sizing:border-box',
    'border:1px solid var(--dcl-system-blue)',
    'background:color-mix(in srgb, var(--dcl-system-blue) 18%, transparent)',
    'pointer-events:none',
    'z-index:5',
  ].join(';');
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  container.appendChild(rectangle);

  const toArea = ({ start, end }: Gesture): ScreenArea => {
    const { innerWidth, innerHeight } = engineWindow;
    return {
      left: clamp(Math.min(start.x, end.x) / innerWidth),
      right: clamp(Math.max(start.x, end.x) / innerWidth),
      top: clamp(Math.min(start.y, end.y) / innerHeight),
      bottom: clamp(Math.max(start.y, end.y) / innerHeight),
    };
  };

  const isDrawing = (g: Gesture | null): g is Gesture =>
    g !== null && g.confirmed && g.dragged && !g.cancelled && g.mode === null;

  const draw = () => {
    if (!isDrawing(gesture)) {
      rectangle.style.display = 'none';
      return;
    }
    if (rectangle.style.display === 'none') hulls.preload();
    const { left, top, right, bottom } = toArea(gesture);
    rectangle.style.display = 'block';
    rectangle.style.left = `${left * 100}%`;
    rectangle.style.top = `${top * 100}%`;
    rectangle.style.width = `${(right - left) * 100}%`;
    rectangle.style.height = `${(bottom - top) * 100}%`;
  };

  const moveTo = (g: Gesture, event: PointerEvent) => {
    g.end = { x: event.clientX, y: event.clientY };
    g.dragged ||= Math.hypot(g.end.x - g.start.x, g.end.y - g.start.y) >= DRAG_THRESHOLD_PX;
  };

  const cancel = () => {
    if (!gesture || gesture.mode !== null) return;
    gesture.cancelled = true;
    draw();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const point = { x: event.clientX, y: event.clientY };
    gesture =
      isEnabled() && !event.altKey
        ? {
            start: point,
            end: point,
            confirmed: false,
            dragged: false,
            cancelled: false,
            mode: null,
          }
        : null;
    draw();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!gesture || gesture.cancelled || gesture.mode !== null) return;
    // A second button, or a release that never arrived. Neither sends its own event.
    if (event.buttons !== 1) {
      cancel();
      return;
    }
    moveTo(gesture, event);
    draw();
  };

  const onPointerUp = (event: PointerEvent) => {
    if (event.button !== 0 || !gesture || gesture.cancelled || gesture.mode !== null) return;
    moveTo(gesture, event);
    gesture.mode = selectionMode(event);
    draw();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !isDrawing(gesture)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
  };

  const select = async (released: Gesture, camera: BusCamera) => {
    if (!released.confirmed || !released.dragged || released.cancelled || !released.mode) return;
    const { mode } = released;
    const area = toArea(released);
    const aspect = engineWindow.innerWidth / engineWindow.innerHeight;
    const items = await hulls.read();
    // Superseded by a later press, or by Play, while the models were loading.
    if (gesture !== released || !isEnabled()) return;
    const entities = Array.from(items)
      .filter(([, shapes]) => shapes.some(hull => isHullInArea(hull, camera, aspect, area)))
      .map(([entity]) => entity);
    events.emit('areaSelect', { entities, mode });
  };

  channel.onmessage = ({ data }: { data: unknown }) => {
    const msg = toAreaMsg(data);
    if (!msg || !gesture) return;
    if (msg.kind === 'area-press') {
      gesture.confirmed = true;
      draw();
    } else {
      select(gesture, msg.camera).catch(error =>
        console.error('[Bevy] Area selection failed', error),
      );
    }
  };

  const capture = { capture: true };
  engineWindow.addEventListener('pointerdown', onPointerDown, capture);
  engineWindow.addEventListener('pointermove', onPointerMove, capture);
  engineWindow.addEventListener('pointerup', onPointerUp, capture);
  engineWindow.addEventListener('pointercancel', cancel, capture);
  engineWindow.addEventListener('blur', cancel);
  engineWindow.addEventListener('keydown', onKeyDown, capture);
  window.addEventListener('keydown', onKeyDown, capture);

  return {
    isDrag: () => gesture !== null && (gesture.dragged || gesture.cancelled),
    disconnect: () => {
      gesture = null;
      channel.onmessage = null;
      channel.close();
      rectangle.remove();
      engineWindow.removeEventListener('pointerdown', onPointerDown, capture);
      engineWindow.removeEventListener('pointermove', onPointerMove, capture);
      engineWindow.removeEventListener('pointerup', onPointerUp, capture);
      engineWindow.removeEventListener('pointercancel', cancel, capture);
      engineWindow.removeEventListener('blur', cancel);
      engineWindow.removeEventListener('keydown', onKeyDown, capture);
      window.removeEventListener('keydown', onKeyDown, capture);
    },
  };
}
