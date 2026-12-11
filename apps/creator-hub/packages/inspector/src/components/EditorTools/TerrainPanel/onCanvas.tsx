import React, { useEffect, useState } from 'react';

import type { TerrainState } from '../../../lib/tools/terrain/session';

import styles from './Overlay.module.css';

type Point = { x: number; y: number };

/**
 * Windows whose pointer and keys belong to the viewport: the page's own and those of the
 * same-origin frames inside `host` (the Bevy engine runs in one, so its events never reach us).
 */
const useViewportWindows = (
  host: HTMLElement | null,
  attach: (win: Window, frame: HTMLIFrameElement | null) => () => void,
) => {
  useEffect(() => {
    if (!host) return;
    const detach = new Map<Window, () => void>();
    const scan = () => {
      for (const frame of host.querySelectorAll('iframe')) {
        let win: Window | null = null;
        try {
          win = frame.contentWindow;
          void win?.document;
        } catch {
          win = null;
        }
        if (win && !detach.has(win)) detach.set(win, attach(win, frame));
      }
    };
    detach.set(window, attach(window, null));
    scan();
    const timer = setInterval(scan, 1000);
    return () => {
      clearInterval(timer);
      for (const off of detach.values()) off();
    };
  }, [host, attach]);
};

/** Where the pointer is over `host`, in its own pixels, or null off it. */
const useViewportPointer = (host: HTMLElement | null): Point | null => {
  const [point, setPoint] = useState<Point | null>(null);
  const attach = React.useCallback(
    (win: Window, frame: HTMLIFrameElement | null) => {
      const onMove = (event: PointerEvent) => {
        if (!host) return;
        const box = host.getBoundingClientRect();
        const offset = frame?.getBoundingClientRect() ?? { left: 0, top: 0 };
        const x = event.clientX + offset.left - box.left;
        const y = event.clientY + offset.top - box.top;
        const inside = x >= 0 && y >= 0 && x <= box.width && y <= box.height;
        // Over our own controls the label would only be in the way.
        const overControls =
          !frame &&
          (event.target as Element | null)?.closest?.(
            'button, input, [role="dialog"], [role="toolbar"], section',
          );
        setPoint(inside && !overControls ? { x, y } : null);
      };
      const onLeave = () => setPoint(null);
      win.addEventListener('pointermove', onMove, true);
      const target = frame ? win.document : null;
      target?.addEventListener('pointerleave', onLeave);
      return () => {
        win.removeEventListener('pointermove', onMove, true);
        target?.removeEventListener('pointerleave', onLeave);
      };
    },
    [host],
  );
  useViewportWindows(host, attach);
  return point;
};

const typing = (target: EventTarget | null) =>
  target instanceof Element &&
  !!target.closest('input, textarea, select, [contenteditable="true"]');

/** True while `?` is held, over the viewport or the editor. */
export const useHeldQuestionMark = (host: HTMLElement | null) => {
  const [held, setHeld] = useState(false);
  const attach = React.useCallback((win: Window) => {
    const onDown = (event: KeyboardEvent) => {
      if (event.key === '?' && !typing(event.target)) setHeld(true);
    };
    const onUp = (event: KeyboardEvent) => {
      if (event.key === '?' || event.key === '/' || event.key === 'Shift') setHeld(false);
    };
    const onBlur = () => setHeld(false);
    win.addEventListener('keydown', onDown, true);
    win.addEventListener('keyup', onUp, true);
    win.addEventListener('blur', onBlur);
    return () => {
      win.removeEventListener('keydown', onDown, true);
      win.removeEventListener('keyup', onUp, true);
      win.removeEventListener('blur', onBlur);
    };
  }, []);
  useViewportWindows(host, attach);
  return held;
};

/** The one thing worth saying at the pointer right now, if anything. */
export const cursorText = (state: TerrainState): string | null => {
  const { brush } = state;
  if (state.adjusting === 'size') return `Size ${brush.radius.toFixed(1)} m`;
  if (state.adjusting === 'strength') return `Strength ${Math.round(brush.strength * 100)}%`;
  if (state.mode === 'water') {
    if (state.waterHover === null) return null;
    return state.waterHover === 'runs-off'
      ? 'Runs off here'
      : `Fills to ${state.waterHover.toFixed(2)} m`;
  }
  if (state.mode === 'sculpt') {
    if (brush.kind === 'ramp')
      return state.rampStart ? 'Click the ramp’s end · Esc' : 'Click the ramp’s start';
    if (brush.kind === 'flatten' && state.flattenHeight !== null) {
      return `Flatten to ${state.flattenHeight.toFixed(2)} m`;
    }
  }
  if (brush.axis !== 'free' && state.mode !== 'generate')
    return `Along ${brush.axis.toUpperCase()}`;
  if (brush.lockPaint) return 'Locking ground · Shift unlocks';
  return null;
};

export const CursorLabel: React.FC<{ state: TerrainState; host: HTMLElement | null }> = ({
  state,
  host,
}) => {
  const point = useViewportPointer(host);
  const text = cursorText(state);
  if (!point || !text) return null;
  return (
    <div
      className={styles.cursorLabel}
      style={{ left: point.x + 18, top: point.y + 18 }}
      aria-hidden="true"
    >
      {text}
    </div>
  );
};

const SHORTCUTS: [string, string][] = [
  ['B + move', 'Brush size'],
  ['Shift B + move', 'Brush strength'],
  ['[  ]', 'Smaller, bigger'],
  ['Shift [  ]', 'Weaker, stronger'],
  ['1 – 9', 'Pick a brush, layer or model'],
  ['0', 'Auto layer'],
  ['Shift', 'Lower, erase, unlock'],
  ['Ctrl', 'Smooth'],
  ['Alt click', 'Pick the height'],
  ['X  Z', 'Keep to one axis'],
  ['L', 'Lock the ground'],
  ['Esc', 'Cancel a ramp or a new ground'],
];

export const ShortcutsChip: React.FC = () => (
  <span className={styles.hintChip}>
    Hold <kbd>?</kbd> for shortcuts
  </span>
);

export const Shortcuts: React.FC = () => (
  <div
    className={styles.shortcuts}
    role="dialog"
    aria-label="Shortcuts"
  >
    <h2 className={styles.shortcutsTitle}>Shortcuts</h2>
    <dl>
      {SHORTCUTS.map(([keys, what]) => (
        <div key={keys}>
          <dt>
            <kbd>{keys}</kbd>
          </dt>
          <dd>{what}</dd>
        </div>
      ))}
    </dl>
  </div>
);
