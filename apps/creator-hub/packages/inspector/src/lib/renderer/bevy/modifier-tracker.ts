/**
 * Tracks the keyboard modifiers of the Bevy viewport: whether a click is a multi-select,
 * and whether Shift is held.
 *
 * The editor-agent scene reports picks from the engine's wasm sandbox, where it can't read
 * raw DOM modifier keys. But the engine iframe is SAME-ORIGIN, so the host can observe its
 * events directly (the input-focus bridge already does).
 */

export interface ModifierTracker {
  /**
   * Whether the latest left-button press in the viewport was made with a multi-select
   * modifier (Shift / Ctrl / Cmd), matching the hierarchy tree's. Read from the press
   * because its pick arrives after the release, when the key may already be up.
   */
  isMultiSelect(): boolean;
  /** Whether that press was made with Alt, read from it for the same reason. */
  isAlt(): boolean;
  /** True while Shift is held down IN THE VIEWPORT (engine-window key events
   * only). Used to toggle snap during a gizmo drag (Shift inverts the Snap panel:
   * snap on → smooth, off → snapped), matching Babylon's `initKeyboard`, which
   * scopes it to the canvas. Shift typed into an inspector field or held for a
   * tree Shift-click must not flip the global Snap setting. */
  isShift(): boolean;
  /** Subscribe to Shift press/release transitions. The snap the selection bridge
   * sends to the agent depends on `isShift()`, so a Shift toggle must re-post the
   * selection — this fires exactly when `isShift()` flips. Returns an unsubscribe. */
  onShiftChange(cb: () => void): () => void;
  /** Move the listeners to a new engine window (after the engine iframe reboots on
   * a layout reload — its contentWindow is replaced). The tracker object identity is
   * preserved so its consumers (pick/selection bridges) keep working. */
  retarget(engineWindow: Window): void;
  disconnect(): void;
}

export interface ModifierTrackerOptions {
  /** The engine iframe's content window (same-origin — we read its events). */
  engineWindow: Window;
}

export function createModifierTracker(options: ModifierTrackerOptions): ModifierTracker {
  let multi = false;
  let alt = false;
  let shift = false;
  const shiftListeners = new Set<() => void>();

  const setShift = (next: boolean) => {
    if (next === shift) return;
    shift = next;
    for (const cb of shiftListeners) cb();
  };

  const onPress = (e: PointerEvent) => {
    if (e.button !== 0) return;
    multi = e.shiftKey || e.ctrlKey || e.metaKey;
    alt = e.altKey;
  };
  const onKey = (e: KeyboardEvent) => setShift(e.shiftKey);
  // A blur (tab/window switch) can eat the keyup, stranding `shift` true — clear it
  // so a later drag isn't a phantom snap-toggle.
  const clearShift = () => setShift(false);

  const capture = { capture: true };
  const attach = (w: Window) => {
    w.addEventListener('pointerdown', onPress, capture);
    w.addEventListener('keydown', onKey, capture);
    w.addEventListener('keyup', onKey, capture);
    w.addEventListener('blur', clearShift, capture);
  };
  const detach = (w: Window) => {
    w.removeEventListener('pointerdown', onPress, capture);
    w.removeEventListener('keydown', onKey, capture);
    w.removeEventListener('keyup', onKey, capture);
    w.removeEventListener('blur', clearShift, capture);
  };

  let currentEngineWindow = options.engineWindow;
  attach(currentEngineWindow);

  return {
    isMultiSelect: () => multi,
    isAlt: () => alt,
    isShift: () => shift,
    onShiftChange: cb => {
      shiftListeners.add(cb);
      return () => shiftListeners.delete(cb);
    },
    retarget: (nextEngineWindow: Window) => {
      if (nextEngineWindow === currentEngineWindow) return;
      detach(currentEngineWindow);
      currentEngineWindow = nextEngineWindow;
      clearShift(); // a reboot drops any held keys
      attach(currentEngineWindow);
    },
    disconnect: () => {
      shiftListeners.clear();
      detach(currentEngineWindow);
    },
  };
}
