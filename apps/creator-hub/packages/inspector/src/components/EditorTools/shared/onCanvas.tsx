import React, { useEffect, useState } from 'react';

import styles from './Overlay.module.css';

import { t, tRich } from '../../../lib/i18n';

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

/** A few words beside the pointer over the viewport, or nothing. */
export const CursorLabel: React.FC<{ text: string | null; host: HTMLElement | null }> = ({
  text,
  host,
}) => {
  const point = useViewportPointer(host);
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

export const ShortcutsChip: React.FC = () => (
  <span className={styles.hintChip}>
    {tRich('Hold <kbd>?</kbd> for shortcuts', { kbd: key => <kbd>{key}</kbd> })}
  </span>
);

/** The tool's keys, as `[keys, what they do]`. */
export type ShortcutRow = [string, string];

export const Shortcuts: React.FC<{ rows: ShortcutRow[] }> = ({ rows }) => (
  <div
    className={styles.shortcuts}
    role="dialog"
    aria-label={t('Shortcuts')}
  >
    <h2 className={styles.shortcutsTitle}>{t('Shortcuts')}</h2>
    <dl>
      {rows.map(([keys, what]) => (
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
