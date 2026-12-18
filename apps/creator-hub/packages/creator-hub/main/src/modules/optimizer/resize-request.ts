import type { TextureResizeRequest } from '/shared/types/optimizer';

// The import dialog asks for each texture at a power-of-two size of 1024 at most (the inspector's
// `fitTextureSide`). The request comes from the inspector iframe, so it is checked here before
// anything is installed or spawned: a huge size would make the worker allocate until it fails.
const MAX_SIDE = 1024;
const MAX_TEXTURES = 256;
// The import takes files of 50 MB at most, and a texture is one of them or a part of one. Every
// texture of a request is written to disk and decoded, so their sizes together are limited too.
const MAX_TEXTURE_BYTES = 50 * 1024 * 1024;
const MAX_REQUEST_BYTES = 256 * 1024 * 1024;

const isSide = (side: unknown) =>
  Number.isInteger(side) &&
  (side as number) >= 1 &&
  (side as number) <= MAX_SIDE &&
  ((side as number) & ((side as number) - 1)) === 0;

/** Throws unless `textures` is a request the import dialog could have sent. */
export function assertResizeRequest(textures: unknown): asserts textures is TextureResizeRequest[] {
  if (!Array.isArray(textures)) throw new Error('The textures to resize must be a list');
  if (textures.length > MAX_TEXTURES) {
    throw new Error(`Cannot resize more than ${MAX_TEXTURES} textures at once`);
  }
  let bytes = 0;
  textures.forEach((texture: Partial<TextureResizeRequest> | null, index) => {
    if (!texture || !(texture.data instanceof Uint8Array)) {
      throw new Error(`Texture ${index} has no image data`);
    }
    if (texture.data.byteLength > MAX_TEXTURE_BYTES) {
      throw new Error(`Texture ${index} is larger than 50 MB`);
    }
    bytes += texture.data.byteLength;
    if (bytes > MAX_REQUEST_BYTES) {
      throw new Error('The textures to resize are larger than 256 MB together');
    }
    if (!isSide(texture.width) || !isSide(texture.height)) {
      throw new Error(
        `Texture ${index} asks for ${texture.width}×${texture.height}: each side must be a power of two up to ${MAX_SIDE}`,
      );
    }
    if (texture.alpha !== 'coverage' && texture.alpha !== 'data') {
      throw new Error(`Texture ${index} has an unknown alpha kind`);
    }
  });
}
