import { createContext, useContext } from 'react';
import type { Entity } from '@dcl/ecs';

import type {
  BlueprintSession,
  BlueprintsState,
  DocumentsState,
  OpenDocument,
} from '../../lib/sdk/blueprints';

/** The blueprints that are open in tabs. */
export type BlueprintTabs = DocumentsState & {
  /** The one on screen, or null while that is the scene. */
  document: OpenDocument | null;
  /** All of them, in the order of the tabs. */
  documents: readonly OpenDocument[];
  /** Opens the blueprint where its copy `top` is, or goes to its tab. */
  open: (id: string, top?: Entity) => void;
  /** Goes to a tab, or to the scene for null. */
  show: (id: string | null) => void;
  /** Writes the blueprint on screen, which changes every copy of it. */
  save: () => void;
  /** Closes a tab, after asking what to do with edits that aren't saved. */
  close: (id: string) => void;
  /** Goes to the scene to play it, after asking the same. */
  leaveToPlay: (play: () => void) => void;
};

export type BlueprintsContextValue = {
  /** For the copies in what is on screen. Null until the scene is loaded. */
  session: BlueprintSession | null;
  state: BlueprintsState;
  /** Null where a blueprint can't be opened: the scene's files are out of the editor's reach. */
  tabs: BlueprintTabs | null;
  /** Asks for a name and makes a blueprint of the entities. */
  startCreating: (entities: readonly Entity[]) => void;
  /** Runs an edit, and tells the creator when it fails. */
  run: (edit: () => Promise<unknown>) => Promise<void>;
};

export const BlueprintsContext = createContext<BlueprintsContextValue | null>(null);

/** The blueprints of the scene, or null when the creator has not turned them on. */
export const useBlueprints = () => useContext(BlueprintsContext);

export const useBlueprintTabs = () => useBlueprints()?.tabs ?? null;
