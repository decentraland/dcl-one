/** Deterministic noise over scene metres, for wavy paint borders and generated hills. */

/** A pseudo-random value in 0..1 for an integer lattice point. */
function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Smooth value noise in 0..1 with one lattice point per unit. */
export function valueNoise(x: number, y: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = smooth(x - x0);
  const ty = smooth(y - y0);
  const a = hash(x0, y0, seed);
  const b = hash(x0 + 1, y0, seed);
  const c = hash(x0, y0 + 1, seed);
  const d = hash(x0 + 1, y0 + 1, seed);
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

/**
 * Fractal noise in 0..1: `octaves` layers of value noise, the first with features `size`
 * units across, each next one half the size and `roughness` times the strength.
 */
export function fbm(
  x: number,
  y: number,
  seed: number,
  size: number,
  octaves: number,
  roughness = 0.5,
): number {
  let value = 0;
  let total = 0;
  let amplitude = 1;
  let scale = 1 / size;
  for (let o = 0; o < octaves; o++) {
    value += valueNoise(x * scale, y * scale, seed + o * 1013) * amplitude;
    total += amplitude;
    amplitude *= roughness;
    scale *= 2;
  }
  return value / total;
}
