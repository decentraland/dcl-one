import { TbBox } from 'react-icons/tb';

import { LevelPanel } from '../../../components/EditorTools/LevelPanel';
import { EDITOR_TOOL_API_VERSION } from '../manifest';
import type { EditorTool } from '../types';
import { LEVEL_DIR, isBlockPath } from './block';
import type { LevelAction, LevelState } from './session';
import { GLTF, TRANSFORM, startLevelSession } from './session';

export const levelTool: EditorTool<LevelState, LevelAction> = {
  manifest: {
    id: 'dcl.level',
    name: 'Level editor',
    version: '0.5.0',
    apiVersion: EDITOR_TOOL_API_VERSION,
    permissions: {
      files: [`${LEVEL_DIR}/**`],
      // A block placed from a custom item has its model in that item's folder.
      // The scene's images can become textures.
      readFiles: ['assets/**', 'custom/**'],
      components: [TRANSFORM, GLTF],
      ground: true,
    },
  },
  label: 'Level editor',
  icon: TbBox,
  experimental: true,
  activate: startLevelSession,
  editModel: {
    label: 'Edit shape',
    applies: isBlockPath,
    action: entity => ({ type: 'select', entity }),
  },
  Overlay: LevelPanel,
};
