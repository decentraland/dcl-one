import type { PBInputModifier } from '@dcl/ecs';

import { t } from '../../../lib/i18n';

export type StandardInput = NonNullable<PBInputModifier['mode']>['standard'];
export type BlockKey = Exclude<keyof StandardInput, 'disableAll'>;

/** What the player can be stopped from doing, in the order the docs list them. */
export const BLOCKABLE: { key: BlockKey; label: string }[] = [
  { key: 'disableWalk', label: t('Walk') },
  { key: 'disableJog', label: t('Jog') },
  { key: 'disableRun', label: t('Run') },
  { key: 'disableJump', label: t('Jump') },
  { key: 'disableDoubleJump', label: t('Double jump') },
  { key: 'disableGliding', label: t('Glide') },
  { key: 'disableEmote', label: t('Emotes') },
];

export function getStandardInput(value: PBInputModifier | null | undefined): StandardInput {
  return value?.mode?.$case === 'standard' ? value.mode.standard : {};
}

export function setStandardInput(
  value: PBInputModifier | null | undefined,
  key: keyof StandardInput,
  checked: boolean,
): PBInputModifier {
  const standard = { ...getStandardInput(value), [key]: checked };
  return { ...value, mode: { $case: 'standard', standard } };
}
