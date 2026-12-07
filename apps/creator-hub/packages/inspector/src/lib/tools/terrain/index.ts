import { TbMountain } from 'react-icons/tb';

import { TerrainPanel } from '../../../components/EditorTools/TerrainPanel';
import { EDITOR_TOOL_API_VERSION } from '../manifest';
import type { EditorTool } from '../types';
import { TERRAIN_DIR } from './codec';
import { createTerrainGround } from './ground';
import type { TerrainAction, TerrainState } from './session';
import { GLTF, GROUND, LOCK, TILE, TRANSFORM, startTerrainSession } from './session';

export const terrainTool: EditorTool<TerrainState, TerrainAction> = {
  manifest: {
    id: 'dcl.terrain',
    name: 'Terrain',
    version: '1.0.0',
    apiVersion: EDITOR_TOOL_API_VERSION,
    permissions: {
      files: [`${TERRAIN_DIR}/**`],
      // The scene's images, which a paint layer can copy as its texture.
      readFiles: ['assets/**/*.png', 'assets/**/*.jpg', 'assets/**/*.jpeg'],
      // Ground and Tile: creating a terrain can replace the ground tiles.
      components: [TRANSFORM, GLTF, LOCK, GROUND, TILE],
    },
  },
  label: 'Terrain',
  icon: TbMountain,
  experimental: true,
  activate: startTerrainSession,
  ground: createTerrainGround,
  Panel: TerrainPanel,
};
