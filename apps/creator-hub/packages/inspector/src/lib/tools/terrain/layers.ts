import grass from './textures/grass.jpg';
import dirt from './textures/dirt.jpg';
import rock from './textures/rock.jpg';
import sand from './textures/sand.jpg';
import snow from './textures/snow.jpg';
import type { LayerCover, LayerRule } from './codec';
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

/**
 * Layers that lie on the ground rather than colour it: a layer added from one of these
 * raises the ground by its cover and, through its rule, settles where it would.
 */
export type CoverPreset = StarterLayer & { rule: LayerRule; cover: LayerCover };

export const COVER_PRESETS: CoverPreset[] = [
  {
    ...starter('snow', 'Snow', snow),
    // Snow keeps to high, gentle ground.
    rule: { slopeMin: 0, slopeMax: 35, heightMin: 6, heightMax: 200 },
    cover: { depth: 0.15, maxSlope: 35 },
  },
  {
    ...starter('sand', 'Sand', sand),
    // Sand gathers on low, flat ground: beaches and hollows.
    rule: { slopeMin: 0, slopeMax: 15, heightMin: 0, heightMax: 1 },
    cover: { depth: 0.05, maxSlope: 20 },
  },
];

/** Every texture the editor ships, once each, for a new layer to start from. */
export const BUILTIN_TEXTURES: StarterLayer[] = [...STARTER_LAYERS, ...COVER_PRESETS].filter(
  (layer, i, all) => all.findIndex(l => l.id === layer.id) === i,
);

/** Metres one texture repeat covers on the ground, the same for every layer. */
export const TEXTURE_TILE_METRES = 4;

/** The bytes of a starter layer's texture, to copy into the scene. */
export async function starterTextureBytes(layer: StarterLayer): Promise<Uint8Array> {
  const response = await fetch(layer.url);
  return new Uint8Array(await response.arrayBuffer());
}
