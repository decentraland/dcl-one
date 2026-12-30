import { createContext, useContext } from 'react';
import type { Entity, Vector3Type } from '@dcl/ecs';

import type {
  Copy,
  Documents,
  DocumentsState,
  LevelSession,
  LevelsState,
  MyLevelsState,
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
  /** The level whose card is selected: its id, or `getMyCard` of one in My levels. */
  selected: string | null;
  /** The one that was just made, whose card makes an entrance. */
  fresh: string | null;
  /** The one that is getting another name on its card. */
  renaming: string | null;
  isSceneFolded: boolean;
  isMineFolded: boolean;
};

/** A level can have a card in both sections. */
export const getMyCard = (id: string) => `my:${id}`;

/** How a level of the scene stands to My levels. `unknown`: that is not found out yet. */
export type Shared = 'none' | 'unknown' | 'same' | 'other';

export function getShared({ isLoaded, levels, isSame }: MyLevelsState, id: string): Shared {
  if (!isLoaded) return 'unknown';
  if (!levels.has(id)) return 'none';
  const same = isSame.get(id);
  return same === undefined ? 'unknown' : same ? 'same' : 'other';
}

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

/** The levels that all scenes share. The ids are the ones that a scene has them under too. */
export type MyLevelsPanel = MyLevelsState & {
  /** Whether the panel is on screen. They are only kept up to date then. */
  setIsShown: (isShown: boolean) => void;
  /** Puts a copy in the scene at `position`, or in the middle, with the level if it lacks that. */
  place: (id: string, position?: Vector3Type) => Promise<void>;
  /** Saves a level of the scene, or the changes to one that is there. */
  save: (id: string) => Promise<void>;
  /** The same for a card that is dropped here, which can be the same already. */
  drop: (id: string) => Promise<void>;
  /** Asks, and gives the level of the scene the version from here. */
  get: (id: string) => void;
  rename: (id: string, name: string) => Promise<void>;
  /** Asks first. One that can't be used goes by its key, here and in `retry`. */
  remove: (id: string) => void;
  /** Tries again to use a level, or to make one of a custom item. */
  retry: (id: string) => Promise<void>;
  /** Puts the card of such an item away. */
  hide: (id: string) => Promise<void>;
  closeNotice: () => void;
  setSavesNewLevels: (isOn: boolean) => void;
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

/**
 * Null until the scene is loaded, and where the host has no place for them. Apart from the rest,
 * or each custom item that becomes a level would draw the whole tree again.
 */
export const MyLevelsContext = createContext<MyLevelsPanel | null>(null);

export const useMyLevels = () => useContext(MyLevelsContext);

/**
 * Whether the custom items of the user are in My levels, which then takes the place of their own
 * tab. Also while that is not known yet, or the tab would be there for a moment.
 */
export function useAreCustomItemsLevels(): boolean {
  const levels = useLevels();
  const myLevels = useMyLevels();
  return !!levels && (!!myLevels || !levels.state.isLoaded);
}

export const useLevelTabs = () => useLevels()?.tabs ?? null;
