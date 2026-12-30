import { TbBox } from 'react-icons/tb';

import { t } from '../../i18n';
import { BlocksPanel } from '../../../components/EditorTools/BlocksPanel';
import { EDITOR_TOOL_API_VERSION } from '../manifest';
import type { EditorTool } from '../types';
import { BLOCKS_DIR, isBlockPath } from './block';
import type { BlocksAction, BlocksState } from './session';
import { GLTF, NAME, TRANSFORM, startBlocksSession } from './session';

export const blocksTool: EditorTool<BlocksState, BlocksAction> = {
  manifest: {
    id: 'dcl.blocks',
    name: 'Blocks',
    version: '0.7.0',
    apiVersion: EDITOR_TOOL_API_VERSION,
    permissions: {
      files: [`${BLOCKS_DIR}/**`],
      // A block placed from a custom item has its model in that item's folder.
      // The scene's images can become textures.
      readFiles: ['assets/**', 'custom/**'],
      components: [TRANSFORM, GLTF, NAME],
      ground: true,
      selection: true,
    },
  },
  label: t('Blocks'),
  icon: TbBox,
  experimental: true,
  worksInLevels: true,
  activate: startBlocksSession,
  editModel: {
    label: t('Edit shape'),
    applies: isBlockPath,
    action: entity => ({ type: 'select', entity }),
  },
  arrange: { start: { type: 'arrange' }, active: state => state.aside !== null },
  Overlay: BlocksPanel,
};
