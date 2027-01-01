import type { ActionPayload, ActionType } from '@dcl/asset-packs';

export type Props = {
  value: Partial<ActionPayload<ActionType.LOAD_LEVEL>>;
  onUpdate: (value: ActionPayload<ActionType.LOAD_LEVEL>) => void;
};
