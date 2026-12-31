import { vi } from 'vitest';

import { EMPTY_STATE } from '../../lib/sdk/levels';
import type { LevelsContextValue } from './context';

/** What the panels get while nothing is loaded, for a test to add to. */
export const createContextValue = (): LevelsContextValue => ({
  session: null,
  state: EMPTY_STATE,
  tabs: null,
  actions: {
    place: vi.fn(async () => {}),
    selectAll: vi.fn(async () => {}),
    goTo: vi.fn(async () => {}),
    unlink: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    duplicate: vi.fn(async () => {}),
    remove: vi.fn(),
  },
  card: {
    selected: null,
    fresh: null,
    renaming: null,
    isSceneFolded: false,
    isMineFolded: false,
  },
  setCard: vi.fn(),
  startCreating: vi.fn(),
  run: async edit => void (await edit()),
});
