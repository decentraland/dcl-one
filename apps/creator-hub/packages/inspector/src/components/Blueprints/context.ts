import { createContext, useContext } from 'react';
import type { Entity, Vector3Type } from '@dcl/ecs';

import type {
  BlueprintSession,
  BlueprintsState,
  Copy,
  Documents,
  DocumentsState,
  OpenDocument,
} from '../../lib/sdk/blueprints';

/** The blueprints that are open in tabs. */
export type BlueprintTabs = DocumentsState &
  Pick<Documents, 'applyToBlueprint' | 'takePicture' | 'setPicture' | 'showChanged'> & {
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
    /** Takes the edits of the one on screen that aren't saved back, as one undo step. */
    discard: () => void;
    /** Closes a tab, after asking what to do with edits that aren't saved. */
    close: (id: string) => void;
    /** Goes to the scene to play it, after asking the same. */
    leaveToPlay: (play: () => void) => void;
  };

/** What the panel of blueprints shows of one of its cards. */
export type CardState = {
  /** The blueprint whose card is selected. */
  selected: string | null;
  /** The one that was just made, whose card makes an entrance. */
  fresh: string | null;
  /** The one that is getting another name on its card. */
  renaming: string | null;
};

export type BlueprintActions = {
  /** Puts a copy at `position`, or in the middle of what is on screen. */
  place: (id: string, position?: Vector3Type) => Promise<void>;
  /** Selects the copies in what is on screen, or in the scene for `inScene`, which it goes to. */
  selectAll: (id: string, options?: { inScene?: boolean }) => Promise<void>;
  /** Goes to a copy in the scene. */
  goTo: (copy: Entity) => Promise<void>;
  /** Makes a copy an ordinary group. */
  unlink: (copy: Copy) => Promise<void>;
  rename: (id: string, name: string) => Promise<void>;
  /** Makes another one with the same contents, whose name can then be typed. */
  duplicate: (id: string) => Promise<void>;
  /** Asks first, and says which other blueprint is in the way. */
  remove: (id: string) => void;
};

export type BlueprintsContextValue = {
  /** For the copies in what is on screen. Null until the scene is loaded. */
  session: BlueprintSession | null;
  state: BlueprintsState;
  /** Null where a blueprint can't be opened: the scene's files are out of the editor's reach. */
  tabs: BlueprintTabs | null;
  actions: BlueprintActions;
  card: CardState;
  setCard: (change: Partial<CardState>) => void;
  /** Asks for a name and makes a blueprint of the entities. */
  startCreating: (entities: readonly Entity[]) => void;
  /** Runs an edit, and tells the creator when it fails. */
  run: (edit: () => Promise<unknown>) => Promise<void>;
};

export const BlueprintsContext = createContext<BlueprintsContextValue | null>(null);

/** The blueprints of the scene, or null when the creator has not turned them on. */
export const useBlueprints = () => useContext(BlueprintsContext);

export const useBlueprintTabs = () => useBlueprints()?.tabs ?? null;
