import { TbBox } from 'react-icons/tb';

import { LevelPanel } from '../../../components/EditorTools/LevelPanel';
import { EDITOR_TOOL_API_VERSION } from '../manifest';
import type { EditorTool } from '../types';
import { LEVEL_DIR } from './block';
import type { LevelAction, LevelState } from './session';
import { GLTF, TRANSFORM, startLevelSession } from './session';

export const levelTool: EditorTool<LevelState, LevelAction> = {
  manifest: {
    id: 'dcl.level',
    name: 'Level editor',
    version: '0.1.0',
    apiVersion: EDITOR_TOOL_API_VERSION,
    permissions: {
      files: [`${LEVEL_DIR}/**`],
      // A block placed from a custom item has its model in that item's folder.
      readFiles: ['assets/**/*.glb', 'custom/**/*.glb'],
      components: [TRANSFORM, GLTF],
    },
  },
  label: 'Level editor',
  icon: TbBox,
  experimental: true,
  activate: startLevelSession,
  Overlay: LevelPanel,
};
