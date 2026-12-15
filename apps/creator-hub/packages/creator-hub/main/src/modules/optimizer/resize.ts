import sharp from 'sharp';

import type { TextureAlpha } from '/shared/types/optimizer';

import { PNG_ENCODE } from './textures';

// Resizes one texture to an exact size, for the import dialog: a model's textures that break the
// scene's size constraints are drawn again at the size that fits (the inspector decides it).
//
// What the alpha channel means decides how it is resized:
// - `coverage`: the texture is the base colour of a blended or masked material, so alpha says how
//   much of each pixel shows. sharp's resize weights each colour by its alpha (premultiplied), so
//   the colour hidden under transparent pixels does not bleed into the edges.
// - `data`: alpha is a channel like the others (an opaque material ignores it, and exporters pack
//   masks or leave zeros there). Weighting by it would darken or erase the colour wherever alpha
//   is low, so each channel is resized on its own and no colour is lost under a transparent pixel.

const QUALITY = 90;

type Raw = { data: Buffer; width: number; height: number; channels: 1 | 2 | 3 | 4 };

/** Resizes raw channels, answering as many channels as it was given. */
async function resizeRaw(raw: Raw, width: number, height: number): Promise<Buffer> {
  const { data, info } = await sharp(raw.data, {
    raw: { width: raw.width, height: raw.height, channels: raw.channels },
  })
    .resize(width, height, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  // sharp may answer one grey channel as three equal ones.
  return info.channels === raw.channels ? data : pick(data, info.channels, 0, raw.channels);
}

/** The channels of `data` from `first` on, `count` of every `channels`, as an image of their own. */
function pick(data: Buffer, channels: number, first: number, count: number): Buffer {
  const pixels = data.length / channels;
  const picked = Buffer.alloc(pixels * count);
  for (let pixel = 0; pixel < pixels; pixel++) {
    for (let channel = 0; channel < count; channel++) {
      picked[pixel * count + channel] = data[pixel * channels + first + channel];
    }
  }
  return picked;
}

async function resizeChannelsApart(input: Buffer, width: number, height: number) {
  const { data, info } = await sharp(input)
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true });
  const colours = (info.channels - 1) as 1 | 3;
  const size = { width: info.width, height: info.height };
  const [colour, alpha] = await Promise.all([
    resizeRaw(
      { ...size, data: pick(data, info.channels, 0, colours), channels: colours },
      width,
      height,
    ),
    resizeRaw({ ...size, data: pick(data, info.channels, colours, 1), channels: 1 }, width, height),
  ]);
  const joined = Buffer.alloc(width * height * info.channels);
  for (let pixel = 0; pixel < width * height; pixel++) {
    colour.copy(joined, pixel * info.channels, pixel * colours, (pixel + 1) * colours);
    joined[pixel * info.channels + colours] = alpha[pixel];
  }
  return sharp(joined, { raw: { width, height, channels: info.channels } });
}

export async function resizeTexture(
  input: Buffer,
  width: number,
  height: number,
  alpha: TextureAlpha,
): Promise<Buffer> {
  const metadata = await sharp(input).metadata();
  const apart = alpha === 'data' && metadata.hasAlpha;
  const resized = apart
    ? await resizeChannelsApart(input, width, height)
    : sharp(input).resize(width, height, { fit: 'fill' });
  switch (metadata.format) {
    case 'png':
      return resized.png(PNG_ENCODE).toBuffer();
    case 'jpeg':
      return resized.jpeg({ quality: QUALITY }).toBuffer();
    case 'webp':
      return resized.webp({ quality: QUALITY }).toBuffer();
    default:
      throw new Error(`Cannot resize a texture in the ${metadata.format} format`);
  }
}
