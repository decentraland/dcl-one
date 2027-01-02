import type { StarterLayer } from '../terrain/layers';
import { msg, t } from '../../i18n';
import { BUILTIN_TEXTURES } from '../terrain/layers';
import redBrick from './textures/red-brick.jpg';
import orangeBrick from './textures/orange-brick.jpg';
import mixedBrick from './textures/mixed-brick.jpg';
import tanBrick from './textures/tan-brick.jpg';
import whiteBrick from './textures/white-brick.jpg';
import blueBrick from './textures/blue-brick.jpg';
import darkBrick from './textures/dark-brick.jpg';
import stoneBlocks from './textures/stone-blocks.jpg';
import castleStone from './textures/castle-stone.jpg';
import stoneSlabs from './textures/stone-slabs.jpg';
import marble from './textures/marble.jpg';
import corrugatedMetal from './textures/corrugated-metal.jpg';
import rustyMetal from './textures/rusty-metal.jpg';
import blueMetal from './textures/blue-metal.jpg';
import metalShutter from './textures/metal-shutter.jpg';
import metalPanels from './textures/metal-panels.jpg';
import metalTread from './textures/metal-tread.jpg';
import woodPlanks from './textures/wood-planks.jpg';
import brownBoards from './textures/brown-boards.jpg';
import darkPlanks from './textures/dark-planks.jpg';
import oldPlanks from './textures/old-planks.jpg';
import whitePlaster from './textures/white-plaster.jpg';
import beigePlaster from './textures/beige-plaster.jpg';
import peelingPlaster from './textures/peeling-plaster.jpg';
import concrete from './textures/concrete.jpg';
import ribbedConcrete from './textures/ribbed-concrete.jpg';
import roofTiles from './textures/roof-tiles.jpg';
import clayRoof from './textures/clay-roof.jpg';
import slateRoof from './textures/slate-roof.jpg';
import floorTiles from './textures/floor-tiles.jpg';
import checkerTiles from './textures/checker-tiles.jpg';
import blueTiles from './textures/blue-tiles.jpg';
import { DEFAULT_UV } from './surface';

/** A texture the editor ships for blocks. */
export type BlockTexture = Pick<StarterLayer, 'id' | 'name' | 'url'> & {
  /** Metres of a wall or floor that one image of it covers. */
  size: number;
};

export type TextureGroup = { id: string; label: string; textures: BlockTexture[] };

const texture = (id: string, name: string, url: string, size: number): BlockTexture => ({
  id,
  name,
  url,
  size,
});

/** The ones the terrain paints with too. */
const terrain = (...ids: string[]): BlockTexture[] =>
  ids.map(id => {
    const { name, url } = BUILTIN_TEXTURES.find(t => t.id === id)!;
    return texture(id, name, url, DEFAULT_UV.scale[0]);
  });

/**
 * What the Paint card offers, by what it is made of. A group has at most nine, so each has a
 * number key. Licences: `textures/README.md`.
 */
export const TEXTURE_GROUPS: TextureGroup[] = [
  {
    id: 'brick',
    label: t('Brick'),
    textures: [
      texture('red-brick', msg('Red brick'), redBrick, 1),
      texture('orange-brick', msg('Orange brick'), orangeBrick, 1),
      texture('mixed-brick', msg('Mixed brick'), mixedBrick, 1.7),
      texture('tan-brick', msg('Tan brick'), tanBrick, 1.5),
      texture('white-brick', msg('Whitewashed brick'), whiteBrick, 2),
      texture('blue-brick', msg('Blue brick'), blueBrick, 1.8),
      texture('dark-brick', msg('Dark brick'), darkBrick, 1.9),
    ],
  },
  {
    id: 'stone',
    label: t('Stone'),
    textures: [
      texture('stone-blocks', msg('Stone blocks'), stoneBlocks, 3),
      texture('castle-stone', msg('Castle stone'), castleStone, 2),
      texture('stone-slabs', msg('Stone slabs'), stoneSlabs, 3),
      texture('marble', msg('Marble'), marble, 2),
      ...terrain('cobblestone', 'dark-cobblestone', 'sandy-flagstone', 'rock'),
    ],
  },
  {
    id: 'metal',
    label: t('Metal'),
    textures: [
      texture('corrugated-metal', msg('Corrugated metal'), corrugatedMetal, 2),
      texture('rusty-metal', msg('Rusty metal'), rustyMetal, 2),
      texture('blue-metal', msg('Blue sheet metal'), blueMetal, 2),
      texture('metal-shutter', msg('Metal shutter'), metalShutter, 2),
      texture('metal-panels', msg('Metal panels'), metalPanels, 2),
      texture('metal-tread', msg('Metal tread plate'), metalTread, 1),
    ],
  },
  {
    id: 'wood',
    label: t('Wood'),
    textures: [
      texture('wood-planks', msg('Wood planks'), woodPlanks, 1.5),
      texture('brown-boards', msg('Brown boards'), brownBoards, 2),
      texture('dark-planks', msg('Dark planks'), darkPlanks, 2),
      texture('old-planks', msg('Old planks'), oldPlanks, 2.25),
    ],
  },
  {
    id: 'plaster',
    label: t('Plaster'),
    textures: [
      texture('white-plaster', msg('White plaster'), whitePlaster, 2),
      texture('beige-plaster', msg('Beige plaster'), beigePlaster, 3),
      texture('peeling-plaster', msg('Peeling plaster'), peelingPlaster, 2),
      texture('concrete', msg('Concrete'), concrete, 2),
      texture('ribbed-concrete', msg('Ribbed concrete'), ribbedConcrete, 2),
    ],
  },
  {
    id: 'tiles',
    label: t('Roof & tiles'),
    textures: [
      texture('roof-tiles', msg('Roof tiles'), roofTiles, 2),
      texture('clay-roof', msg('Clay roof tiles'), clayRoof, 2.5),
      texture('slate-roof', msg('Slate roof'), slateRoof, 1.5),
      texture('floor-tiles', msg('Floor tiles'), floorTiles, 1.9),
      texture('checker-tiles', msg('Checkered tiles'), checkerTiles, 2),
      texture('blue-tiles', msg('Blue tiles'), blueTiles, 1),
    ],
  },
  {
    id: 'ground',
    label: t('Ground'),
    textures: terrain(
      'grass',
      'bermuda-grass',
      'centipede-grass',
      'dirt',
      'mud',
      'sand',
      'desert-sand',
      'dusty-sand',
      'snow',
    ),
  },
];

const ALL = TEXTURE_GROUPS.flatMap(group => group.textures);

export const blockTexture = (id: string) => ALL.find(t => t.id === id);

/** The one the editor ships that a file beside a model was copied from. */
export const textureOfFile = (file: string | undefined) =>
  file === undefined ? undefined : blockTexture(file.replace(/-[0-9a-f]{16}\.jpg$/, ''));
