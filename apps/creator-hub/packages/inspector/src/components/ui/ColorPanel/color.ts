export type Rgb = { r: number; g: number; b: number };

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** `abc`, `#aabbcc` → `#AABBCC`; undefined when `text` is not a hex colour. */
export function normalizeHex(text: string): string | undefined {
  const match = HEX.exec(text.trim());
  if (!match) return undefined;
  const digits =
    match[1].length === 3
      ? match[1]
          .split('')
          .map(c => c + c)
          .join('')
      : match[1];
  return `#${digits.toUpperCase()}`;
}

/** `#RRGGBB` → 0–255 channels. */
export function hexToRgb(hex: string): Rgb {
  const digits = (normalizeHex(hex) ?? '#FFFFFF').slice(1);
  return {
    r: parseInt(digits.slice(0, 2), 16),
    g: parseInt(digits.slice(2, 4), 16),
    b: parseInt(digits.slice(4, 6), 16),
  };
}

const hex2 = (n: number) =>
  Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, '0');

/** 0–255 channels → `#RRGGBB`. */
export function rgbToHex({ r, g, b }: Rgb): string {
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`.toUpperCase();
}
