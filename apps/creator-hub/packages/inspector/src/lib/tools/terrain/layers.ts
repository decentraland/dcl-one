import grass from './textures/grass.jpg';
import dirt from './textures/dirt.jpg';
import rock from './textures/rock.jpg';
import sand from './textures/sand.jpg';
import snow from './textures/snow.jpg';
import bermudaGrass from './textures/bermuda-grass.jpg';
import centipedeGrass from './textures/centipede-grass.jpg';
import mud from './textures/mud.jpg';
import desertSand from './textures/desert-sand.jpg';
import dustySand from './textures/dusty-sand.jpg';
import sandyFlagstone from './textures/sandy-flagstone.jpg';
import cobblestone from './textures/cobblestone.jpg';
import darkCobblestone from './textures/dark-cobblestone.jpg';
import type { LayerCover, LayerRule } from './codec';
import { TEXTURE_DIR } from './paths';
import { fetchBytes } from './fetch-bytes';
import { msg } from '../../i18n/msg';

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
  starter('grass', msg('Grass'), grass),
  starter('dirt', msg('Dirt'), dirt),
  starter('rock', msg('Rock'), rock),
  starter('sand', msg('Sand'), sand),
];

/**
 * Layers that lie on the ground rather than colour it: a layer added from one of these
 * raises the ground by its cover and, through its rule, settles where it would.
 */
export type CoverPreset = StarterLayer & { rule: LayerRule; cover: LayerCover };

export const COVER_PRESETS: CoverPreset[] = [
  {
    ...starter('snow', msg('Snow'), snow),
    // Snow keeps to high, gentle ground.
    rule: { slopeMin: 0, slopeMax: 35, heightMin: 6, heightMax: 200 },
    cover: { depth: 0.15, maxSlope: 35 },
  },
  {
    ...starter('sand', msg('Sand'), sand),
    // Sand gathers on low, flat ground: beaches and hollows.
    rule: { slopeMin: 0, slopeMax: 15, heightMin: 0, heightMax: 1 },
    cover: { depth: 0.05, maxSlope: 20 },
  },
];

/** The ground textures of the editor's asset packs, offered beside the starter ones. */
export const ASSET_PACK_TEXTURES: StarterLayer[] = [
  starter('bermuda-grass', msg('Bermuda grass'), bermudaGrass),
  starter('centipede-grass', msg('Centipede grass'), centipedeGrass),
  starter('mud', msg('Mud'), mud),
  starter('desert-sand', msg('Desert sand'), desertSand),
  starter('dusty-sand', msg('Dusty sand'), dustySand),
  starter('sandy-flagstone', msg('Sandy flagstone'), sandyFlagstone),
  starter('cobblestone', msg('Cobblestone'), cobblestone),
  starter('dark-cobblestone', msg('Dark cobblestone'), darkCobblestone),
];

/** Every texture the editor ships, once each, for a new layer to start from. */
export const BUILTIN_TEXTURES: StarterLayer[] = [
  ...STARTER_LAYERS,
  ...COVER_PRESETS,
  ...ASSET_PACK_TEXTURES,
].filter((layer, i, all) => all.findIndex(l => l.id === layer.id) === i);

/**
 * The mean linear colour of each texture the editor ships, by its id: what the ground of a
 * layer looks like from a few metres away, for the grass that grows on it.
 */
const TEXTURE_COLORS: Record<string, [number, number, number]> = {
  grass: [0.06, 0.108, 0.023],
  dirt: [0.126, 0.085, 0.05],
  rock: [0.192, 0.124, 0.076],
  sand: [0.223, 0.171, 0.107],
  snow: [0.719, 0.748, 0.818],
  'bermuda-grass': [0.056, 0.153, 0.05],
  'centipede-grass': [0.111, 0.203, 0.051],
  mud: [0.282, 0.122, 0.102],
  'desert-sand': [0.772, 0.267, 0.07],
  'dusty-sand': [0.485, 0.163, 0.055],
  'sandy-flagstone': [0.264, 0.173, 0.088],
  cobblestone: [0.337, 0.235, 0.162],
  'dark-cobblestone': [0.174, 0.172, 0.166],
};

/**
 * The linear colour a layer's ground shows: its texture's mean times the layer's colour.
 * Null for a creator's own texture, whose colours the editor has not measured.
 */
export function groundColorOf(layer: {
  texture: string;
  color?: [number, number, number];
}): [number, number, number] | null {
  const builtin = BUILTIN_TEXTURES.find(b => b.texture === layer.texture);
  const mean = builtin && TEXTURE_COLORS[builtin.id];
  if (!mean) return null;
  const color = layer.color ?? [1, 1, 1];
  return [mean[0] * color[0], mean[1] * color[1], mean[2] * color[2]];
}

/** Metres one texture repeat covers on the ground, the same for every layer. */
export const TEXTURE_TILE_METRES = 4;

/** The bytes of a starter layer's texture, to copy into the scene. */
export async function starterTextureBytes(layer: Pick<StarterLayer, 'url'>): Promise<Uint8Array> {
  return fetchBytes(layer.url);
}
