import React, { useCallback, useRef, useState } from 'react';

import { ColorPanelPopover } from '../ColorPanel';
import { TextField } from '../TextField';
import { type Color4, color4ToRgba, color4ToRgbHex, hexToColor4 } from './color';

import './RgbaColorField.css';

interface RgbaColorFieldProps {
  value: Color4;
  onChange: (c: Color4) => void;
}

const HEX = /^#?([0-9a-f]{6}|[0-9a-f]{8})$/i;

export const RgbaColorField: React.FC<RgbaColorFieldProps> = ({ value, onChange }) => {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const dismiss = useCallback(() => setOpen(false), []);

  const rgba = color4ToRgba(value);
  const swatchBg = `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${rgba.a})`;

  const commitHex = (raw: string) => {
    const hex = raw.trim();
    if (!HEX.test(hex)) return;
    const parsed = hexToColor4(hex);
    const digits = hex.replace('#', '').length;
    onChange(digits === 8 ? parsed : { ...parsed, a: value.a ?? 1 });
  };

  const commitAlpha = (raw: string) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    onChange({ ...value, a: Math.max(0, Math.min(100, n)) / 100 });
  };

  return (
    <div className="RgbaColorField">
      <button
        ref={anchorRef}
        type="button"
        className="RgbaColorSwatch"
        onClick={() => setOpen(o => !o)}
        aria-label="Pick color"
      >
        <span
          className="RgbaColorSwatchFill"
          style={{ backgroundColor: swatchBg }}
        />
      </button>
      <TextField
        className="RgbaColorHex"
        aria-label="Hex color"
        value={color4ToRgbHex(value)}
        onChange={e => commitHex(e.target.value)}
      />
      <TextField
        className="RgbaColorAlpha"
        type="number"
        aria-label="Opacity percent"
        rightLabel="%"
        value={String(Math.round((value.a ?? 1) * 100))}
        onChange={e => commitAlpha(e.target.value)}
      />
      <ColorPanelPopover
        anchorRef={anchorRef}
        open={open}
        onClose={dismiss}
        value={color4ToRgbHex(value)}
        alpha={value.a ?? 1}
        onChange={(hex, alpha) => onChange({ ...hexToColor4(hex), a: alpha })}
      />
    </div>
  );
};

export default RgbaColorField;
