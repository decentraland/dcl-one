type RGB = readonly [number, number, number]

/** `#rgb` or `#rrggbb`; anything else is not read. */
function hexRGB(color: string): RGB | undefined {
  const match = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color.trim())
  if (!match) return undefined
  const digits = match[1]!.length === 3 ? [...match[1]!].map((d) => d + d) : match[1]!.match(/../g)!
  return digits.map((pair) => Number.parseInt(pair, 16)) as unknown as RGB
}

function luminance(rgb: RGB): number {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function ratio(a: RGB, b: RGB): number {
  const la = luminance(a),
    lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const toHex = (rgb: RGB) =>
  '#' + rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')

/** Composite two opaque hex colours in sRGB, as the modal's layers do. */
export function mixColors(color: string, overlay: string, amount: number): string {
  const base = hexRGB(color)
  const top = hexRGB(overlay)
  if (!base || !top) return color
  const mix = (i: 0 | 1 | 2) => base[i] + (top[i] - base[i]) * amount
  return toHex([mix(0), mix(1), mix(2)])
}

export function mixWithWhite(color: string, amount: number): string {
  return mixColors(color, '#ffffff', amount)
}

/** The WCAG contrast ratio of two hex colors, or undefined when either is not a hex color. */
export function contrastRatio(a: string, b: string): number | undefined {
  const ra = hexRGB(a),
    rb = hexRGB(b)
  return ra && rb ? ratio(ra, rb) : undefined
}

/**
 * `color` mixed toward white in 5% steps until it reaches `minimum` contrast on every background (dark surfaces), so
 * a member's color keeps its hue and reads on them. A color that already reads, or is not hex, comes back as given.
 */
export function readableOnDark(
  color: string,
  backgrounds: readonly string[],
  minimum = 4.5
): string {
  const surfaces = backgrounds
    .map(hexRGB)
    .filter((surface): surface is RGB => surface !== undefined)
  if (!hexRGB(color) || surfaces.length === 0) return color
  for (let step = 0; step <= 20; step++) {
    const mixed = step ? mixWithWhite(color, step / 20) : color
    if (surfaces.every((surface) => ratio(hexRGB(mixed)!, surface) >= minimum)) return mixed
  }
  return '#ffffff'
}

/** Keep white when it passes. Black reaches 4.5:1 on every background where white falls short. */
export function textToneOn(background: string): 'light' | 'dark' {
  const contrast = contrastRatio('#ffffff', background)
  return contrast !== undefined && contrast < 4.5 ? 'dark' : 'light'
}
