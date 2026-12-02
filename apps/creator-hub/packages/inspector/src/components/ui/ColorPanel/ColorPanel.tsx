import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { HexColorPicker, RgbaColorPicker } from 'react-colorful';

import { usePopoverPosition } from '../usePopoverPosition';
import { hexToRgb, normalizeHex, rgbToHex } from './color';

import styles from './ColorPanel.module.css';

export type ColorPanelProps = {
  /** `#RRGGBB`. */
  value: string;
  /** Opacity from 0 to 1. Leave it out for a colour that has none: the panel then hides it. */
  alpha?: number;
  onChange: (value: string, alpha: number) => void;
};

/**
 * The Creator Hub colour picker (Figma `ColourPanel`): a saturation and brightness square, a hue
 * slider, an opacity slider when the colour has one, and the hex value and opacity as text.
 */
export function ColorPanel({ value, alpha, onChange }: ColorPanelProps) {
  const hex = normalizeHex(value) ?? '#FFFFFF';
  const hasAlpha = alpha !== undefined;
  const rgba = useMemo(() => ({ ...hexToRgb(hex), a: alpha ?? 1 }), [hex, alpha]);
  // What the user is typing; the fields show the value again once they leave them.
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [alphaDraft, setAlphaDraft] = useState<string | null>(null);

  const commitHex = (text: string) => {
    // only a full value: `ab` on the way to `abcdef` is not the colour `#AABB..`
    if (!/^#?[0-9a-f]{6}$/i.test(text.trim())) return;
    onChange(normalizeHex(text)!, alpha ?? 1);
  };
  const commitAlpha = (text: string) => {
    const n = Number(text.replace('%', '').trim());
    if (Number.isFinite(n)) onChange(hex, Math.max(0, Math.min(100, n)) / 100);
  };

  return (
    <div
      className={styles.panel}
      data-alpha={hasAlpha || undefined}
    >
      {hasAlpha ? (
        <RgbaColorPicker
          color={rgba}
          onChange={next => onChange(rgbToHex(next), next.a)}
        />
      ) : (
        <HexColorPicker
          color={hex}
          onChange={next => onChange(normalizeHex(next) ?? hex, 1)}
        />
      )}
      <div className={styles.values}>
        <label className={styles.hex}>
          <span
            className={styles.swatch}
            style={{ backgroundColor: hex }}
            aria-hidden="true"
          />
          <input
            aria-label="Hex colour"
            spellCheck={false}
            maxLength={7}
            value={hexDraft ?? hex.slice(1)}
            onChange={event => {
              setHexDraft(event.target.value);
              commitHex(event.target.value);
            }}
            onBlur={() => setHexDraft(null)}
          />
        </label>
        {hasAlpha && (
          <label className={styles.alpha}>
            <input
              aria-label="Opacity percent"
              inputMode="numeric"
              value={alphaDraft ?? String(Math.round((alpha ?? 1) * 100))}
              onChange={event => {
                setAlphaDraft(event.target.value);
                commitAlpha(event.target.value);
              }}
              onBlur={() => setAlphaDraft(null)}
            />
            <span aria-hidden="true">%</span>
          </label>
        )}
      </div>
    </div>
  );
}

export type ColorPanelPopoverProps = ColorPanelProps & {
  anchorRef: React.RefObject<HTMLElement>;
  open: boolean;
  onClose: () => void;
  /** Shown under the panel, for example a button that unsets the colour. */
  footer?: React.ReactNode;
};

/** The colour panel beside the field that opened it. Escape and a click outside close it. */
export function ColorPanelPopover({
  anchorRef,
  open,
  onClose,
  footer,
  ...panel
}: ColorPanelPopoverProps): React.ReactElement | null {
  const popoverRef = useRef<HTMLDivElement>(null);
  const position = usePopoverPosition({
    anchorRef,
    popoverRef,
    open,
    onDismiss: onClose,
    side: 'left',
    gap: 12,
  });

  useEffect(() => {
    if (!open) return;
    // Captured, so a flyout or modal under the panel stays open: Escape closes the panel first.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div
      ref={popoverRef}
      className={styles.popover}
      data-color-panel
      role="dialog"
      aria-label="Colour"
      style={{ top: position.top, left: position.left }}
    >
      <ColorPanel {...panel} />
      {footer && <div className={styles.footer}>{footer}</div>}
    </div>,
    document.body,
  );
}

export default ColorPanel;
