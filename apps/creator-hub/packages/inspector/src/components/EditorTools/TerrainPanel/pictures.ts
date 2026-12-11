import type { BiomeId } from '../../../lib/tools/terrain/biomes';
import type { WaterStyle } from '../../../lib/tools/terrain/codec';

import lakeArt from './water/lake.jpg';
import tropicalArt from './water/tropical.jpg';
import swampWaterArt from './water/swamp.jpg';
import forestArt from './biomes/forest.jpg';
import meadowArt from './biomes/meadow.jpg';
import beachArt from './biomes/beach.jpg';
import snowArt from './biomes/snow.jpg';
import swampArt from './biomes/swamp.jpg';
import beachRockArt from './scatter/beach-rock.jpg';
import beachgrassArt from './scatter/beachgrass.jpg';
import bigMossyRockArt from './scatter/big-mossy-rock.jpg';
import blueWildflowersArt from './scatter/blue-wildflowers.jpg';
import bushArt from './scatter/bush.jpg';
import dandelionArt from './scatter/dandelion.jpg';
import fernPlantArt from './scatter/fern-plant.jpg';
import greyBoulderArt from './scatter/grey-boulder.jpg';
import moodyDeadTreeArt from './scatter/moody-dead-tree.jpg';
import palmTreeArt from './scatter/palm-tree.jpg';
import pinkWildflowersArt from './scatter/pink-wildflowers.jpg';
import shoreGrassArt from './scatter/shore-grass.jpg';
import yellowWildflowersArt from './scatter/yellow-wildflowers.jpg';

// Pictures of the tools' own output in the editor, like `presets/`: 240×180 jpg.

export const WATER_ART: Record<WaterStyle, string> = {
  lake: lakeArt,
  tropical: tropicalArt,
  swamp: swampWaterArt,
};

export const BIOME_ART: Record<BiomeId, string> = {
  forest: forestArt,
  meadow: meadowArt,
  beach: beachArt,
  snow: snowArt,
  swamp: swampArt,
};

/**
 * A patch of each biome model scattered on the ground, by its asset-pack name. The rest show
 * their asset-pack picture: a tree too wide or too tall for a one-parcel picture, a model too
 * small to read in one.
 */
export const SCATTER_ART: Record<string, string> = {
  'Beach Rock': beachRockArt,
  Beachgrass: beachgrassArt,
  'Big Mossy Rock': bigMossyRockArt,
  'Blue Wildflowers': blueWildflowersArt,
  Bush: bushArt,
  Dandelion: dandelionArt,
  'Fern Plant': fernPlantArt,
  'Grey Boulder': greyBoulderArt,
  'Moody Dead Tree': moodyDeadTreeArt,
  'Palm Tree': palmTreeArt,
  'Pink Wildflowers': pinkWildflowersArt,
  'Shore Grass': shoreGrassArt,
  'Yellow Wildflowers': yellowWildflowersArt,
};
