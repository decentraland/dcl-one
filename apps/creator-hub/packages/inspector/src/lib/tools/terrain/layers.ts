import grass from './textures/grass.jpg';
import dirt from './textures/dirt.jpg';
import rock from './textures/rock.jpg';
import sand from './textures/sand.jpg';
import { TEXTURE_DIR } from './paths';

/** A paint layer the editor ships, with the URL its texture loads from in the editor. */
export type StarterLayer = { id: string; name: string; texture: string; url: string };

const starter = (id: string, name: string, url: string): StarterLayer => ({
  id,
  name,
  texture: `${TEXTURE_DIR}/${id}.jpg`,
  url,
});

/** The layers a new terrain starts with, in paint-byte order. Licences: `textures/README.md`. */
export const STARTER_LAYERS: StarterLayer[] = [
  starter('grass', 'Grass', grass),
  starter('dirt', 'Dirt', dirt),
  starter('rock', 'Rock', rock),
  starter('sand', 'Sand', sand),
];

/** Metres one texture repeat covers on the ground, the same for every layer. */
export const TEXTURE_TILE_METRES = 4;

/** The bytes of a starter layer's texture, to copy into the scene. */
export async function starterTextureBytes(layer: StarterLayer): Promise<Uint8Array> {
  const response = await fetch(layer.url);
  return new Uint8Array(await response.arrayBuffer());
}
