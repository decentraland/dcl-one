import type { FlyInput } from '@dcl/inspector-bevy-protocol';

/**
 * Fly-camera movement keys, captured on the host. The engine runs in a same-origin iframe, so its key events reach
 * the engine window. The engine maps WASD and Space to player InputActions that walk the avatar, so the bridge swallows
 * them in free camera and forwards the held state to the agent.
 */

export interface FlyInputBridgeOptions {
  engineWindow: Window;
  onChange: (input: FlyInput) => void;
  /** True while the editor camera is the free fly-camera. Movement keys are captured only then; in the player camera they walk the avatar. */
  isFreeCamera: () => boolean;
  isEditingEnabled?: () => boolean;
}

const MOVEMENT_KEYS: Record<string, keyof FlyInput> = {
  KeyW: 'forward',
  KeyS: 'backward',
  KeyA: 'left',
  KeyD: 'right',
  Space: 'up',
};

const VERTICAL_KEYS: Record<string, keyof FlyInput> = {
  KeyE: 'up',
  KeyQ: 'down',
};

const RELEASED: FlyInput = {
  forward: false,
  backward: false,
  left: false,
  right: false,
  up: false,
  down: false,
};

export function createFlyInputBridge(options: FlyInputBridgeOptions): () => void {
  const { engineWindow, onChange, isFreeCamera } = options;
  const isEditingEnabled = options.isEditingEnabled ?? (() => true);
  // E and Space both mean up, so each key is tracked on its own and the flags are derived: releasing E while Space is held keeps rising.
  const held = new Set<string>();

  const derive = (): FlyInput => {
    const input = { ...RELEASED };
    for (const key of held) {
      const flag = MOVEMENT_KEYS[key] ?? VERTICAL_KEYS[key];
      if (flag) input[flag] = true;
    }
    return input;
  };

  let last = derive();
  const publish = () => {
    const next = derive();
    if ((Object.keys(next) as (keyof FlyInput)[]).every(k => next[k] === last[k])) return;
    last = next;
    onChange(next);
  };

  const owns = (code: string): boolean => {
    if (code in VERTICAL_KEYS) return isEditingEnabled();
    if (code in MOVEMENT_KEYS) return isFreeCamera();
    return false;
  };

  const swallow = (e: KeyboardEvent): void => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // A modifier combo (Cmd+S, Cmd+D…) is an editor shortcut, never movement.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (!owns(e.code)) return;
    swallow(e);
    held.add(e.code);
    publish();
  };
  const onKeyUp = (e: KeyboardEvent) => {
    // A keyup belongs to whoever got its keydown: release held keys even if the mode flipped, so no flag sticks, and let through a keyup whose keydown reached the engine.
    if (!held.delete(e.code)) return;
    swallow(e);
    publish();
  };
  // Losing focus can swallow a keyup mid-hold, so release everything on blur.
  const onBlur = () => {
    if (held.size === 0) return;
    held.clear();
    publish();
  };

  engineWindow.addEventListener('keydown', onKeyDown as EventListener, { capture: true });
  engineWindow.addEventListener('keyup', onKeyUp as EventListener, { capture: true });
  engineWindow.addEventListener('blur', onBlur);

  return () => {
    engineWindow.removeEventListener(
      'keydown',
      onKeyDown as EventListener,
      {
        capture: true,
      } as never,
    );
    engineWindow.removeEventListener('keyup', onKeyUp as EventListener, { capture: true } as never);
    engineWindow.removeEventListener('blur', onBlur);
  };
}
