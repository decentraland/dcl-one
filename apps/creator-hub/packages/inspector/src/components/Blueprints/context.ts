import { createContext, useContext } from 'react';
import type { Entity } from '@dcl/ecs';

import type { BlueprintSession, BlueprintsState } from '../../lib/sdk/blueprints';

export type BlueprintsContextValue = {
  /** Null until the scene is loaded, and when the scene's SDK is too old for blueprints. */
  session: BlueprintSession | null;
  state: BlueprintsState;
  isSdkTooOld: boolean;
  /** Asks for a name and makes a blueprint of the entities. */
  startCreating: (entities: readonly Entity[]) => void;
  /** Runs an edit, and tells the creator when it fails. */
  run: (edit: () => Promise<unknown>) => Promise<void>;
};

export const BlueprintsContext = createContext<BlueprintsContextValue | null>(null);

/** The blueprints of the scene, or null when the creator has not turned them on. */
export const useBlueprints = () => useContext(BlueprintsContext);
