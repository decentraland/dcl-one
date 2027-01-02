import type { ActionPayload, ActionType } from '@dcl/asset-packs';

import { t } from '../../../../lib/i18n';

export interface Props {
  value: Partial<ActionPayload<ActionType.PLAY_ANIMATION>>;
  /** Animation clip names available on the entity's GLTF. */
  animations: string[];
  onUpdate: (value: ActionPayload<ActionType.PLAY_ANIMATION>) => void;
}

export enum PLAY_MODE {
  PLAY_ONCE = 'play-once',
  LOOP = 'loop',
}

export const PLAY_MODE_OPTIONS = [
  {
    label: t('Play Once'),
    value: PLAY_MODE.PLAY_ONCE,
  },
  {
    label: t('Loop'),
    value: PLAY_MODE.LOOP,
  },
];
