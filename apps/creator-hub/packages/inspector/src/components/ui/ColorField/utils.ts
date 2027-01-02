import { Color4, Color3 } from '@dcl/ecs-math';

import { t } from '../../../lib/i18n';

export enum Options {
  BASICS,
  CUSTOM,
}

export const OPTIONS = [
  {
    value: Options.BASICS,
    label: t('Basics'),
  },
  {
    value: Options.CUSTOM,
    label: t('Custom'),
  },
];

export const COLORS = [
  {
    value: '#FFFFFF',
    label: t('White'),
  },
  {
    value: '#000000',
    label: t('Black'),
  },
  {
    value: '#FFA500',
    label: t('Orange'),
  },
  {
    value: '#0000FF',
    label: t('Blue'),
  },
  {
    value: '#FF0000',
    label: t('Red'),
  },
  {
    value: '#FFFF00',
    label: t('Yellow'),
  },
  {
    value: '#00FF00',
    label: t('Green'),
  },
];

export function toHex(value?: Color4 | Color3): string {
  if (!value) return COLORS[0].value;
  return Color3.toHexString(value);
}

export function toColor4(value?: string): Color4 {
  if (!value) return Color4.fromHexString(COLORS[0].value);
  return Color4.fromHexString(value);
}

export function toColor3(value?: string): Color3 {
  if (!value) return Color3.fromHexString(COLORS[0].value);
  return Color3.fromHexString(value);
}

export function toHexOrUndefined(value?: Color4 | Color3): string | undefined {
  if (!value) return undefined;
  return Color3.toHexString(value);
}

export function toColor4OrUndefined(value?: string): Color4 | undefined {
  if (!value) return undefined;
  return Color4.fromHexString(value);
}

export function toColor3OrUndefined(value?: string): Color3 | undefined {
  if (!value) return undefined;
  return Color3.fromHexString(value);
}
