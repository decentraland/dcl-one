/** Pixel measurements on captures — deterministic, no model. Used by render-valid and, as a guard, before any model call. */
import { decodePngSafe } from "./images.js";

/**
 * Share of pixels that are drawn. On a picture with transparency (the renderer draws on a transparent background) a
 * pixel is drawn when its alpha is above `tolerance`. On an opaque one the item sits on a smooth vertical gradient, so each
 * row's first pixel is that row's backdrop and a pixel whose red, green or blue sits farther than `tolerance` from it is
 * drawn. Channels are compared one by one: a dark red glove (86, 12, 16) is about as bright as a grey backdrop
 * (50, 50, 50), so a brightness-only test read it as backdrop.
 */
export function subjectRatio(bytes: Uint8Array, tolerance: number): number | undefined {
  const png = decodePngSafe(bytes);
  if (!png || png.depth !== 8 || png.channels < 3) return undefined;
  const { width, height, channels, data } = png;
  let subject = 0;
  if (channels === 4) {
    let transparent = false;
    for (let o = 3; o < data.length; o += 4) {
      if (data[o] > tolerance) subject++;
      if (data[o] < 255) transparent = true;
    }
    if (transparent) return subject / (width * height);
    subject = 0;
  }
  for (let y = 0; y < height; y++) {
    const row = y * width * channels;
    const [r, g, b] = [data[row], data[row + 1], data[row + 2]];
    for (let x = 0; x < width; x++) {
      const o = row + x * channels;
      if (Math.abs(data[o] - r) > tolerance || Math.abs(data[o + 1] - g) > tolerance || Math.abs(data[o + 2] - b) > tolerance) subject++;
    }
  }
  return subject / (width * height);
}
