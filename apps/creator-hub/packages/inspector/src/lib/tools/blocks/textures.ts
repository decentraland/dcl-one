import type { ToolContext } from '../types';
import { t } from '../../i18n';
import { fitTexture, readImageInfo, textureProblem } from '../terrain/image';
import { starterTextureBytes } from '../terrain/layers';
import { BLOCKS_DIR, baseName, imageType, textureName } from './block';
import { blockTexture } from './texture-catalog';

/** A texture to put on a face: one the editor ships, an image of the scene, or a file picked. */
export type TextureChoice =
  | { builtin: string }
  | { path: string }
  | { name: string; bytes: Uint8Array };

/** The textures blocks show, read once each; blocks name them by file, in the model's folder. */
export function createTextures(files: ToolContext['files']) {
  const loaded = new Map<string, { bytes: Uint8Array; url: string; path: string }>();

  /** `path` is where the scene has the file; a new one is saved in the blocks' folder. */
  const keep = (name: string, bytes: Uint8Array, path = `${BLOCKS_DIR}/${name}`) => {
    if (loaded.has(name)) return;
    const blob = new Blob([bytes as BlobPart], { type: imageType(name) });
    loaded.set(name, { bytes, url: URL.createObjectURL(blob), path });
  };

  return {
    /** Load the textures of a model that sits in `folder`; one that is missing shows as colour. */
    async load(names: string[], folder: string) {
      await Promise.all(
        names.map(async name => {
          if (loaded.has(name)) return;
          const path = `${folder}/${name}`;
          const bytes = await files.read(path);
          if (bytes) keep(name, bytes, path);
        }),
      );
    },
    /** Bring an image to the texture rules; returns its file name, and what was changed. */
    async take(choice: TextureChoice): Promise<{ name: string; note: string | null }> {
      let source: { name: string; bytes: Uint8Array | null };
      if ('builtin' in choice) {
        const builtin = blockTexture(choice.builtin);
        if (!builtin) throw new Error(t('That texture is not part of the editor.'));
        source = { name: `${builtin.id}.jpg`, bytes: await starterTextureBytes(builtin) };
      } else if ('path' in choice) {
        source = { name: baseName(choice.path), bytes: await files.read(choice.path) };
      } else source = choice;
      if (!source.bytes) throw new Error(t('{name} could not be read.', { name: source.name }));
      const { bytes, note } = await fitTexture(source.name, source.bytes);
      const problem = textureProblem(source.name, bytes);
      if (problem) throw new Error(problem);
      const name = await textureName(source.name, bytes, readImageInfo(bytes)!.format);
      keep(name, bytes);
      return { name, note };
    },
    /** For the previews: Babylon loads the URL, Bevy the scene file. */
    of(name: string) {
      const texture = loaded.get(name);
      return texture ? { url: texture.url, path: texture.path } : null;
    },
    /** The files a model saved in `assets/blocks` needs beside it that aren't there. */
    async missing(names: string[]): Promise<Record<string, Uint8Array>> {
      if (names.length === 0) return {};
      const there = new Set(await files.list(BLOCKS_DIR));
      const out: Record<string, Uint8Array> = {};
      for (const name of names) {
        const path = `${BLOCKS_DIR}/${name}`;
        const texture = loaded.get(name);
        if (texture && !there.has(path)) out[path] = texture.bytes;
      }
      return out;
    },
    dispose() {
      for (const { url } of loaded.values()) URL.revokeObjectURL(url);
      loaded.clear();
    },
  };
}
