import crypto from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';

import {
  DEFAULT_OPTIMIZE_OPTIONS,
  type DenoiseLevel,
  type TextureCategory,
  type TextureFormat,
  type TextureOptions,
} from '/shared/types/optimizer';

export const CATEGORY_PRIORITY: Record<TextureCategory, number> = {
  baseColor: 5,
  normal: 4,
  orm: 3,
  emissive: 2,
  other: 1,
};

const SLOT_MAP: Record<string, TextureCategory> = {
  baseColorTexture: 'baseColor',
  metallicRoughnessTexture: 'orm',
  normalTexture: 'normal',
  occlusionTexture: 'orm',
  emissiveTexture: 'emissive',
};

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

const FORMAT_TO_EXT: Record<TextureFormat, string> = {
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp',
};

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const FORMAT_TO_MIME: Record<TextureFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

// Lossless, where the PNG gain is. sharp's defaults (compressionLevel 6, adaptive filtering off) are what exporters write,
// so leaving them re-encodes for nothing. Measured on 1024²/1920² scene textures: 11.70 MB → 6.85 MB (41%), against 8.72 MB
// (25%) for the @wasm-codecs/oxipng pass, in half the time. Do NOT add `effort`: sharp turns it into `palette: true`,
// which quantises to 256 colours and is lossy.
const PNG_ENCODE = { compressionLevel: 9, adaptiveFiltering: true } as const;

const DENOISE_SETTINGS: Record<
  DenoiseLevel,
  { median: number; sharpen?: { sigma: number } } | null
> = {
  off: null,
  light: { median: 3, sharpen: { sigma: 0.5 } },
  medium: { median: 3, sharpen: { sigma: 0.8 } },
  strong: { median: 5, sharpen: { sigma: 1.0 } },
};

export function classifyTextureSlot(slotName: string): TextureCategory {
  return SLOT_MAP[slotName] ?? 'other';
}

export function mimeToExtension(mimeType: string | null): string {
  return (mimeType && MIME_TO_EXT[mimeType]) || '.png';
}

export function extensionForFormat(format: TextureFormat): string {
  return FORMAT_TO_EXT[format];
}

// The glTF writer copies images[].mimeType through, so a sidecar texture must carry the file's type: a loader trusting
// mimeType over the extension would decode a .webp as the PNG the source claimed. Null when the extension says nothing.
export function mimeForPath(filePath: string): string | null {
  return EXT_TO_MIME[path.extname(filePath).toLowerCase()] ?? null;
}

// Sidecar names go verbatim into glTF URIs, which loaders read as URLs: drop the URL-reserved characters (# % & + ; =)
// rather than percent-encode them, since not every explorer decodes consistently.
export function sanitizeFilename(name: string): string {
  // oxlint-disable-next-line no-control-regex -- control chars are intentionally stripped from filenames
  return name.replace(/[<>:"/\\|?*#%&+;=\x00-\x1f]/g, '_').replace(/\s+/g, '_');
}

export async function pixelHash(input: Buffer): Promise<string | null> {
  try {
    const raw = await sharp(input).raw().toBuffer();
    return crypto.createHash('sha256').update(raw).digest('hex');
  } catch {
    return null;
  }
}

// `transformed`: the pixels changed (resize, denoise, 16→8-bit), not just re-encoded. Byte counts cannot tell the two apart.
export type CompressResult = { data: Buffer; ext: string; mime: string; transformed: boolean };

type SharpPipeline = ReturnType<typeof sharp>;

export async function compressImage(
  input: Buffer,
  category: TextureCategory,
  sourceMime: string | null,
  options: TextureOptions,
): Promise<CompressResult> {
  if (!options.compress) {
    return {
      data: input,
      ext: mimeToExtension(sourceMime),
      mime: sourceMime || 'image/png',
      transformed: false,
    };
  }

  const format = options.format;
  // A size of 0 or below reaches sharp as resize(null, 0), which throws for every texture. Floor it here so no caller turns a
  // bad number into a failed run. A missing size (an options object from an older app) falls back to the default.
  const maxHeight = Math.max(
    1,
    options.sizes?.[category] ??
      options.sizes?.other ??
      DEFAULT_OPTIMIZE_OPTIONS.textures.sizes.other,
  );
  const denoise = DENOISE_SETTINGS[options.denoise];

  let metadata: Awaited<ReturnType<SharpPipeline['metadata']>>;
  try {
    metadata = await sharp(input).metadata();
  } catch {
    return {
      data: input,
      ext: mimeToExtension(sourceMime),
      mime: sourceMime || 'image/png',
      transformed: false,
    };
  }

  const needsResize = (metadata.height ?? 0) > maxHeight;
  // 16-bit PNGs are dead weight for DCL's 8-bit GPU uploads (Genesis Plaza: 19 files, 36 MB, re-encoded to ~8 MB). Counted as
  // a transform, so the re-encode is always kept for them.
  const needsDepthReduction = metadata.depth === 'ushort';
  const needsTransform = needsResize || !!denoise || needsDepthReduction;

  const applyTransforms = (pipeline: SharpPipeline): SharpPipeline => {
    let p = pipeline;
    if (needsResize) p = p.resize(null, maxHeight, { withoutEnlargement: true });
    if (denoise) {
      p = p.median(denoise.median);
      if (denoise.sharpen) p = p.sharpen(denoise.sharpen);
    }
    return p;
  };

  if (format === 'png') {
    const encoded = await applyTransforms(sharp(input)).png(PNG_ENCODE).toBuffer();
    // A re-encode that gained nothing is worse than its input, and recompressEmbedded writes back whatever it receives. Keep
    // the original unless it IS a PNG already and nothing was applied to it.
    const worthIt = needsTransform || metadata.format !== 'png' || encoded.length < input.length;
    return {
      data: worthIt ? encoded : input,
      ext: '.png',
      mime: 'image/png',
      transformed: needsTransform,
    };
  }

  let pipeline = applyTransforms(sharp(input));
  if (format === 'jpeg') {
    if (metadata.channels === 4) {
      pipeline = pipeline.flatten({ background: { r: 255, g: 255, b: 255 } });
    }
    pipeline = pipeline.jpeg({ quality: options.quality });
  } else {
    pipeline = pipeline.webp({ quality: options.quality });
  }

  const data = await pipeline.toBuffer();
  return {
    data,
    ext: FORMAT_TO_EXT[format],
    mime: FORMAT_TO_MIME[format],
    transformed: needsTransform,
  };
}
