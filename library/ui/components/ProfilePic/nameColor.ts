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

/** `color` with `amount` (0 to 1) of white laid over it, as a hex color; a color that is not hex comes back as given. */
export function mixWithWhite(color: string, amount: number): string {
  const rgb = hexRGB(color)
  return rgb ? toHex(rgb.map((c) => c + (255 - c) * amount) as unknown as RGB) : color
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

/** Whether light or dark text reads better on a hex background; light when it is not hex. */
export function textToneOn(background: string, dark: string): 'light' | 'dark' {
  const onWhite = contrastRatio('#ffffff', background),
    onDark = contrastRatio(dark, background)
  return onWhite !== undefined && onDark !== undefined && onWhite < 4.5 && onDark > onWhite
    ? 'dark'
    : 'light'
}
