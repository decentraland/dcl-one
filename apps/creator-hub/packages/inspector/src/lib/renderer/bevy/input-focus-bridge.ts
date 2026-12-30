/**
 * Input-focus bridge between the inspector (host document) and the Bevy engine
 * iframe. The engine runs in a SAME-ORIGIN iframe, so when the viewport has focus
 * its key events go to the ENGINE window, not ours — and the inspector's shortcut
 * listeners never see them. Conversely, when the inspector UI (toolbar, tree) has
 * focus, the engine iframe doesn't get keys, so the fly-camera's WASD stops until
 * you click back into the viewport.
 *
 * Because the iframe is same-origin we don't need the engine page to cooperate
 * (it's the external bevy build): the host attaches listeners directly to the
 * engine window.
 *
 *  1. Editor shortcuts (Ctrl/Cmd combos + a few named keys) are RE-DISPATCHED
 *     onto the host window, so undo/save/focus/etc. fire whether the viewport or
 *     a panel holds focus. Bare movement keys (WASD/Space) are NOT forwarded —
 *     they stay engine-only so the fly camera keeps driving.
 *  2. A pointer-down anywhere in the viewport re-focuses the iframe, so returning
 *     to the viewport after using a panel resumes keyboard movement without a
 *     deliberate focus click.
 *
 * Modelled on bevy-editor's `embed.ts` forwardEngineKeys (same engine + iframe
 * setup).
 */
import { usedByTool } from '../tool-keys';

const copies = new WeakSet<Event>();
/** Whether a host key event is this bridge's copy of one the engine window had. */
export const isEngineKeyCopy = (event: Event) => copies.has(event);

// BARE (unmodified) keys the inspector treats as editor shortcuts. Deliberately
// excludes every fly-camera movement key — w/a/s/d/space — so those stay
// engine-only and can't double-fire or be hijacked. Modifier combos (undo/redo/
// copy/paste/save/duplicate = Ctrl/Cmd+letter) are forwarded separately in
// isForwardedKey, so letters like `d` (Cmd+D duplicate) still work WITH a
// modifier while bare `d` (move right) does not forward. Named keys matched
// exactly; letters case-insensitively.
const BARE_SHORTCUT_KEYS = new Set([
  'f', // focus selected
  'm', // position gizmo
  'g', // position gizmo (Blender's grab)
  'r', // rotation gizmo
  'x', // scale gizmo
  'Delete',
  'Backspace',
]);

// The numeric-transform grammar (#1087): axis letters, digits, Enter and Escape, forwarded
// while that entry is armed (Escape also while a tool is open, Enter also while it opens the
// selection). They are ordinary scene input the rest of the
// time — a bare `2` must keep reaching a running scene — so unlike the set above
// they can't be allowlisted outright. `x` is in both: it opens the entry as the
// scale tool, then means the X axis once armed.
const TRANSFORM_INPUT_KEYS = new Set([
  'x',
  'y',
  'z',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '.',
  ',',
  '-',
  'Enter',
  'Escape',
]);

// Shift+C switches the camera between the player and the free camera. It is a
// preview control, not an editing shortcut, so it reaches the editor in Interact
// mode too, while the scene runs.
function isCameraToggle(e: KeyboardEvent): boolean {
  return e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.code === 'KeyC';
}

function isForwardedKey(
  e: KeyboardEvent,
  isTransformInputArmed: () => boolean,
  isToolActive: () => boolean,
): boolean {
  if (isCameraToggle(e)) return true;
  // Modifier combos are always editor shortcuts (undo/redo/copy/paste/save/dup).
  if (e.metaKey || e.ctrlKey) return true;
  if (BARE_SHORTCUT_KEYS.has(e.key) || BARE_SHORTCUT_KEYS.has(e.key.toLowerCase())) return true;
  // Leaves the open editor tool; ordinary scene input the rest of the time.
  if (e.key === 'Escape' && isToolActive()) return true;
  return (
    isTransformInputArmed() &&
    (TRANSFORM_INPUT_KEYS.has(e.key) || TRANSFORM_INPUT_KEYS.has(e.key.toLowerCase()))
  );
}

export interface InputFocusBridgeOptions {
  engineWindow: Window;
  /** The host window to re-dispatch onto. Defaults to the real `window`. */
  hostWindow?: Window;
  /** The engine iframe element, refocused on viewport pointer-down. */
  iframe?: HTMLIFrameElement;
  /** True while editing is on (default). When editing is OFF (the "Interact"
   * toggle, #1458), BARE editor-shortcut keys (F, Delete…) are NOT forwarded to
   * the editor — they reach only the running scene (F = IA_SECONDARY). Modifier
   * combos (undo/save/copy) are still forwarded (they don't conflict with scene
   * input). Defaults to always-on. */
  isEditingEnabled?: () => boolean;
  /** True while numeric transform entry is armed, gating TRANSFORM_INPUT_KEYS.
   * Injected rather than imported so the bridge stays a pure function of its
   * options. Defaults to never-armed. */
  isTransformInputArmed?: () => boolean;
  /** True while an editor tool (Blocks, Terrain) is open: Escape is then forwarded, unless
   * the tool used the press itself or editing is off. Defaults to no tool. */
  isToolActive?: () => boolean;
  /** True while Enter opens what is selected. Defaults to never. */
  isEnterShortcut?: () => boolean;
  /** Called when the viewport is double-clicked. */
  onDoubleClick?: () => void;
}

/**
 * Wire the engine iframe's input to the host. Returns a disconnect fn.
 */
export function createInputFocusBridge(options: InputFocusBridgeOptions): () => void {
  const { engineWindow } = options;
  const hostWindow = options.hostWindow ?? window;
  const iframe = options.iframe;
  const isEditingEnabled = options.isEditingEnabled ?? (() => true);
  const isTransformInputArmed = options.isTransformInputArmed ?? (() => false);
  const isToolActive = options.isToolActive ?? (() => false);
  // Keys whose press was forwarded. Their release must follow even when the press ended the
  // state that allowed it (Escape closes the tool): hotkeys-js counts a key without a release
  // as still held, and then matches no other shortcut.
  const forwardedDown = new Set<string>();

  const onKey = (e: KeyboardEvent) => {
    if (usedByTool(e)) return;
    const isOwedRelease = e.type === 'keyup' && forwardedDown.delete(e.code);
    const isEnter = e.key === 'Enter' && options.isEnterShortcut?.();
    if (!isOwedRelease && !isEnter && !isForwardedKey(e, isTransformInputArmed, isToolActive)) {
      return;
    }
    const isModifierCombo = e.metaKey || e.ctrlKey;
    // In Interact mode (editing off), a BARE editor-shortcut key (F, Delete…)
    // must reach only the running scene, not fire the editor action — don't forward
    // it. Modifier combos (undo/save/copy) don't map to scene input, so keep
    // forwarding those regardless. The engine always receives the raw event.
    if (!isOwedRelease && !isEditingEnabled() && !isModifierCombo && !isCameraToggle(e)) return;
    if (e.type === 'keydown') forwardedDown.add(e.code);
    // The re-dispatched host event can't cancel the real engine event, so cancel
    // the BROWSER default here for modifier combos (e.g. Cmd+D = bookmark).
    if (isModifierCombo) e.preventDefault();
    // Re-dispatch on the host so the inspector's shortcut listeners fire as if it
    // had focus. The engine still receives the original event (not cancelled).
    //
    // Two things the forwarded event MUST carry, or nothing fires (#1370):
    //  - keyCode/which: hotkeys-js matches shortcuts by NUMERIC keyCode, not
    //    `key`. A KeyboardEvent built without keyCode reports keyCode 0, so
    //    hotkeys-js matches nothing — this is why forwarded shortcuts were dead.
    //  - the right dispatch target: hotkeys-js attaches a listener PER bound
    //    element and only fires handlers bound to the element that received the
    //    event. The Toolbar binds undo/redo/save on `document`; the Renderer binds
    //    copy/paste/delete/duplicate/focus/zoom on `document.body`. Dispatching on
    //    `body` fires the body listener AND bubbles to the document listener (each
    //    filters to its own handlers — no double-fire), so BOTH sets work. A
    //    dispatch on `document` alone would miss the body-bound ones.
    const doc = hostWindow.document;
    const target = (doc && (doc.body ?? doc)) ?? hostWindow;
    const copy = new KeyboardEvent(e.type, {
      key: e.key,
      code: e.code,
      keyCode: e.keyCode,
      which: e.which,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
      bubbles: true,
      cancelable: true,
    } as KeyboardEventInit);
    copies.add(copy);
    target.dispatchEvent(copy);
  };

  // Returning to the viewport resumes movement without a deliberate focus click. An engine
  // that already has the focus keeps it: focusing the iframe again can blur the engine in the
  // middle of the press, which ends a held button (see tool-surface-bridge.ts).
  const onPointerDown = () => {
    if (!engineWindow.document?.hasFocus()) iframe?.focus();
  };
  const onDoubleClick = () => options.onDoubleClick?.();

  for (const type of ['keydown', 'keyup'] as const) {
    engineWindow.addEventListener(type, onKey as EventListener, { capture: true });
  }
  engineWindow.addEventListener('pointerdown', onPointerDown, { capture: true });
  engineWindow.addEventListener('dblclick', onDoubleClick, { capture: true });

  return () => {
    for (const type of ['keydown', 'keyup'] as const) {
      engineWindow.removeEventListener(type, onKey as EventListener, { capture: true } as never);
    }
    engineWindow.removeEventListener('pointerdown', onPointerDown, { capture: true } as never);
    engineWindow.removeEventListener('dblclick', onDoubleClick, { capture: true } as never);
  };
}
