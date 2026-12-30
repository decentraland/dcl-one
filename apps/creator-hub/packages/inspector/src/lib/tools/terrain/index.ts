import { TbMountain } from 'react-icons/tb';

import { t } from '../../i18n';
import { TerrainPanel } from '../../../components/EditorTools/TerrainPanel';
import { EDITOR_TOOL_API_VERSION } from '../manifest';
import type { EditorTool } from '../types';
import { TERRAIN_DIR } from './codec';
import { createTerrainGround } from './ground';
import type { TerrainAction, TerrainState } from './session';
import {
  GLTF,
  GROUND,
  LOCK,
  MATERIAL,
  MESH_RENDERER,
  SCENE,
  TILE,
  TRANSFORM,
  TWEEN,
  startTerrainSession,
} from './session';

export const terrainTool: EditorTool<TerrainState, TerrainAction> = {
  manifest: {
    id: 'dcl.terrain',
    name: 'Terrain',
    version: '1.0.0',
    apiVersion: EDITOR_TOOL_API_VERSION,
    permissions: {
      files: [`${TERRAIN_DIR}/**`],
      // The scene's images, which a paint layer can copy as its texture, and its models
      // (with the buffers and images a .gltf names), which the scatter brush repeats.
      readFiles: [
        'assets/**/*.png',
        'assets/**/*.jpg',
        'assets/**/*.jpeg',
        'assets/**/*.glb',
        'assets/**/*.gltf',
        'assets/**/*.bin',
      ],
      // Ground and Tile: creating a terrain can replace the ground tiles. The scene's
      // metadata: a save lifts the spawn points its ground buries. Mesh, material and tween:
      // removing the ripple entities an earlier build put under water bodies.
      components: [TRANSFORM, GLTF, LOCK, GROUND, TILE, SCENE, MESH_RENDERER, MATERIAL, TWEEN],
      // The asset packs' nature models, for the scatter brush.
      catalog: true,
    },
  },
  label: t('Terrain'),
  icon: TbMountain,
  experimental: true,
  activate: startTerrainSession,
  ground: createTerrainGround,
  Overlay: TerrainPanel,
};
