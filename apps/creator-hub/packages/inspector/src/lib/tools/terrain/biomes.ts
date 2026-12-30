import { t } from '../../i18n';

/**
 * Biomes the biome brush paints: one stroke lays the texture, grows grass where the biome has
 * it and scatters the models, each picked by its weight. Textures are the editor's own
 * (`layers.ts`); models are the asset packs' Nature items, by name.
 */
export type BiomeId = 'forest' | 'meadow' | 'beach' | 'snow' | 'swamp';

export type Biome = {
  id: BiomeId;
  label: string;
  /** A `BUILTIN_TEXTURES` id. */
  texture: string;
  /**
   * Nature models by catalog name; a heavier one is picked more often. `scale` sizes the
   * copies a biome places: the packs' trees are some 20 m tall and over 15 m wide, wider
   * than a parcel, so at their own size none would fit a small scene.
   */
  models: { name: string; weight: number; scale?: [number, number] }[];
  grass: boolean;
  /** What a stroke leaves, in a few words. */
  line: string;
};

export const BIOMES: Biome[] = [
  {
    id: 'forest',
    label: t('Forest'),
    texture: 'grass',
    models: [
      { name: 'Green Oak Tree', weight: 2, scale: [0.3, 0.5] },
      { name: 'Stylized Pine Tree', weight: 2, scale: [0.3, 0.5] },
      { name: 'Fern Plant', weight: 3 },
      { name: 'Bush', weight: 2 },
    ],
    grass: true,
    line: t('Grass, oaks, pines, ferns and bushes'),
  },
  {
    id: 'meadow',
    label: t('Meadow'),
    texture: 'bermuda-grass',
    models: [
      { name: 'Yellow Wildflowers', weight: 3 },
      { name: 'Blue Wildflowers', weight: 2 },
      { name: 'Pink Wildflowers', weight: 2 },
      { name: 'Dandelion', weight: 1 },
    ],
    grass: true,
    line: t('Grass and wildflowers'),
  },
  {
    id: 'beach',
    label: t('Beach'),
    texture: 'sand',
    models: [
      { name: 'Palm Tree', weight: 1 },
      { name: 'Beachgrass', weight: 3 },
      { name: 'Beach Rock', weight: 1, scale: [0.3, 0.6] },
    ],
    grass: false,
    line: t('Sand, palms, beach grass and rocks'),
  },
  {
    id: 'snow',
    label: t('Snow'),
    texture: 'snow',
    models: [
      { name: 'Stylized Pine Tree', weight: 3, scale: [0.3, 0.5] },
      { name: 'Grey Boulder', weight: 1 },
      { name: 'Moody Dead Tree', weight: 1 },
    ],
    grass: false,
    line: t('Snow, pines, boulders and bare trees'),
  },
  {
    id: 'swamp',
    label: t('Swamp'),
    texture: 'mud',
    models: [
      { name: 'Shore Grass', weight: 3 },
      { name: 'Wild Mushroom', weight: 2 },
      { name: 'Moody Dead Tree', weight: 1 },
      { name: 'Big Mossy Rock', weight: 1 },
    ],
    grass: true,
    line: t('Mud, reeds, mushrooms and dead trees'),
  },
];

export const biomeById = (id: BiomeId) => BIOMES.find(b => b.id === id) ?? BIOMES[0];
