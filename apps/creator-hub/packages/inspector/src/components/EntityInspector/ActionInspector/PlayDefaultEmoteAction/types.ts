import type { ActionPayload, ActionType } from '@dcl/asset-packs';

import { BUILT_IN_EMOTES } from '../../../../lib/logic/emotes';

export interface Props {
  value: Partial<ActionPayload<ActionType.PLAY_DEFAULT_EMOTE>>;
  onUpdate: (value: ActionPayload<ActionType.PLAY_DEFAULT_EMOTE>) => void;
}

/** The built-in animations, one list with the AvatarShape panel's. */
export const EMOTE_OPTIONS = [...BUILT_IN_EMOTES];
