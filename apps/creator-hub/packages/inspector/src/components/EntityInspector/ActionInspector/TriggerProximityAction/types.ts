import type { ActionPayload, ActionType } from '@dcl/asset-packs';
import { ProximityLayer } from '@dcl/asset-packs';

import { t } from '../../../../lib/i18n';

export interface Props {
  value: Partial<ActionPayload<ActionType.DAMAGE>>;
  onUpdate: (value: ActionPayload<ActionType.DAMAGE>) => void;
}

export const LayerOptions = [
  {
    value: ProximityLayer.ALL,
    label: t('All'),
  },
  {
    value: ProximityLayer.PLAYER,
    label: t('Player'),
  },
  {
    value: ProximityLayer.NON_PLAYER,
    label: t('Non Player'),
  },
];
