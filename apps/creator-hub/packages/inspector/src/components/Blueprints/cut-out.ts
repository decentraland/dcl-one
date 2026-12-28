type Color = readonly [number, number, number];

/** How much darker, and how much brighter, than the background a pixel of it can be. */
const DARKER = 3;
const BRIGHTER = 12;

/**
 * Puts another background behind what stands on a plain one. The light that something gives off
 * into the background stays. An image without a plain background stays as it is.
 */
export function replaceBackground(
  { data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>,
  color: Color,
) {
  const at = (x: number, y: number) => y * width + x;
  const corners = [at(0, 0), at(width - 1, 0), at(0, height - 1), at(width - 1, height - 1)];
  const [r, g, b] = [0, 1, 2].map(
    channel => corners.reduce((sum, pixel) => sum + data[pixel * 4 + channel], 0) / corners.length,
  );
  const plain = [r, g, b];
  const isBackground = (pixel: number) =>
    plain.every((value, channel) => {
      const difference = data[pixel * 4 + channel] - value;
      return difference >= -DARKER && difference <= BRIGHTER;
    });
  if (!corners.every(isBackground)) return;

  // From the edge inwards, so that something as dark as the background keeps what is inside it.
  const seen = new Uint8Array(width * height);
  const queue: number[] = [];
  const visit = (pixel: number) => {
    if (seen[pixel]) return;
    seen[pixel] = 1;
    if (isBackground(pixel)) queue.push(pixel);
  };
  for (let x = 0; x < width; x++) [at(x, 0), at(x, height - 1)].forEach(visit);
  for (let y = 0; y < height; y++) [at(0, y), at(width - 1, y)].forEach(visit);
  for (let i = 0; i < queue.length; i++) {
    const pixel = queue[i];
    const x = pixel % width;
    if (x > 0) visit(pixel - 1);
    if (x < width - 1) visit(pixel + 1);
    if (pixel >= width) visit(pixel - width);
    if (pixel < width * (height - 1)) visit(pixel + width);
  }
  for (const pixel of queue) {
    for (const channel of [0, 1, 2]) {
      const i = pixel * 4 + channel;
      data[i] = color[channel] + Math.max(0, data[i] - plain[channel]);
    }
  }
}
