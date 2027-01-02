import type { Entity } from '@dcl/ecs';

import { t } from '../../../lib/i18n';

export enum LightKind {
  POINT = 'point',
  SPOT = 'spot',
}

export const LIGHT_TYPE_OPTIONS = [
  { label: t('Point Light'), value: LightKind.POINT },
  { label: t('Spot Light'), value: LightKind.SPOT },
];

export type LightInput = {
  type: LightKind;
  active: boolean;
  color: string;
  intensity: string;
  shadow: boolean;
  shadowMaskSrc?: string;
  range?: string;
  spot?: {
    innerAngle: string;
    outerAngle: string;
  };
};

export type Props = { entities: Entity[]; initialOpen?: boolean };
