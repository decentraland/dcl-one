import type { PBPointerEvents_Entry, PBPointerEvents_Info } from '@dcl/ecs';
import { InputAction, PointerEventType } from '@dcl/ecs';

import { t } from '../../../lib/i18n';

export function mapValueToPointerEvent(value: string): PointerEventType | undefined {
  return POINTER_EVENTS_TYPES.find($ => $.value === Number(value))?.value;
}

export function mapValueToInputAction(value: string): InputAction | undefined {
  return INPUT_ACTIONS.find($ => $.value === Number(value))?.value;
}

// `maxCameraDistance` stays optional: the proto's default is "none", and the
// inspector doesn't model the field — defaulting it would write a real camera
// distance limit into every pointer event.
type PointerEventInfoDefaults = Required<Omit<PBPointerEvents_Info, 'maxCameraDistance'>> &
  Pick<PBPointerEvents_Info, 'maxCameraDistance'>;

export function getDefaultPointerEvent(
  def?: Partial<PBPointerEvents_Entry>,
): PBPointerEvents_Entry & { eventInfo: PointerEventInfoDefaults } {
  return {
    eventType: def?.eventType ?? PointerEventType.PET_DOWN,
    eventInfo: {
      button: InputAction.IA_ANY,
      // untranslated: players read it in the scene
      hoverText: 'Interact',
      maxDistance: 10,
      showFeedback: true,
      showHighlight: true,
      maxPlayerDistance: 0,
      priority: 0,
      ...def?.eventInfo,
    },
  };
}

export const DEFAULTS = getDefaultPointerEvent();

export const INPUT_ACTIONS = [
  {
    value: 0,
    label: t('Pointer'),
  },
  {
    value: 1,
    label: t('Primary (E)'),
  },
  {
    value: 2,
    label: t('Secondary (F)'),
  },
  {
    value: 3,
    label: t('Any'),
  },
  {
    value: 4,
    label: t('Forward'),
  },
  {
    value: 5,
    label: t('Backward'),
  },
  {
    value: 6,
    label: t('Right'),
  },
  {
    value: 7,
    label: t('Left'),
  },
  {
    value: 8,
    label: t('Jump'),
  },
  {
    value: 9,
    label: t('Walk'),
  },
  {
    value: 10,
    label: t('Action 3'),
  },
  {
    value: 11,
    label: t('Action 4'),
  },
  {
    value: 12,
    label: t('Action 5'),
  },
  {
    value: 13,
    label: t('Action 6'),
  },
];

export const POINTER_EVENTS_TYPES = [
  {
    value: 0,
    label: t('Up##the button is let go'),
  },
  {
    value: 1,
    label: t('Down##the button is pressed'),
  },
  {
    value: 2,
    label: t('Hover enter'),
  },
  {
    value: 3,
    label: t('Hover leave'),
  },
];
