import { createContext, useContext } from 'react';
import type { Entity, Vector3Type } from '@dcl/ecs';

import type {
  Copy,
  Documents,
  DocumentsState,
  LevelSession,
  LevelsState,
  OpenDocument,
} from '../../lib/sdk/levels';

/** The levels that are open in tabs. */
export type LevelTabs = DocumentsState &
  Pick<Documents, 'applyToLevel' | 'takePicture' | 'setPicture' | 'showChanged'> & {
    /** The one on screen, or null while that is the scene. */
    document: OpenDocument | null;
    /** All of them, in the order of the tabs. */
    documents: readonly OpenDocument[];
    /** Opens the level where its copy `top` is, or goes to its tab. */
    open: (id: string, top?: Entity) => void;
    /** Goes to a tab, or to the scene for null. */
    show: (id: string | null) => void;
    /** Writes the level on screen, which changes every copy of it. */
    save: () => void;
    /** Takes the edits of the one on screen that aren't saved back, as one undo step. */
    discard: () => void;
    /** Closes a tab, after asking what to do with edits that aren't saved. */
    close: (id: string) => void;
    /** Goes to the scene to play it, after asking the same. */
    leaveToPlay: (play: () => void) => void;
  };

/** What the panel of levels shows of one of its cards. */
export type CardState = {
  /** The level whose card is selected. */
  selected: string | null;
  /** The one that was just made, whose card makes an entrance. */
  fresh: string | null;
  /** The one that is getting another name on its card. */
  renaming: string | null;
};

export type LevelActions = {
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
  /** Asks first, and says which other level is in the way. */
  remove: (id: string) => void;
};

export type LevelsContextValue = {
  /** For the copies in what is on screen. Null until the scene is loaded. */
  session: LevelSession | null;
  state: LevelsState;
  /** Null where a level can't be opened: the scene's files are out of the editor's reach. */
  tabs: LevelTabs | null;
  actions: LevelActions;
  card: CardState;
  setCard: (change: Partial<CardState>) => void;
  /** Asks for a name and makes a level of the entities. */
  startCreating: (entities: readonly Entity[]) => void;
  /** Runs an edit, and tells the creator when it fails. */
  run: (edit: () => Promise<unknown>) => Promise<void>;
};

export const LevelsContext = createContext<LevelsContextValue | null>(null);

/** The levels of the scene, or null when the creator has not turned them on. */
export const useLevels = () => useContext(LevelsContext);

export const useLevelTabs = () => useLevels()?.tabs ?? null;
