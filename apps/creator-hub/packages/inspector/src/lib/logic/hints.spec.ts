import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getSceneClient } from '../rpc/scene';
import { dismissHint, isHintDismissed } from './hints';

vi.mock('../rpc/scene', () => ({ getSceneClient: vi.fn() }));

describe('one-time hints', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.mocked(getSceneClient).mockReset();
  });

  describe('inside Creator Hub', () => {
    let stored: string[];

    beforeEach(() => {
      stored = [];
      vi.mocked(getSceneClient).mockReturnValue({
        getDismissedHints: vi.fn(async () => ({ ids: [...stored] })),
        dismissHint: vi.fn(async (id: string) => {
          stored.push(id);
        }),
      } as any);
    });

    it('should keep a closed hint in the host settings, so a new launch finds it', async () => {
      expect(await isHintDismissed('terrain.first-run')).toBe(false);
      await dismissHint('terrain.first-run');
      expect(stored).toEqual(['terrain.first-run']);
      // A relaunch starts with empty iframe storage.
      localStorage.clear();
      expect(await isHintDismissed('terrain.first-run')).toBe(true);
    });
  });

  describe('when the host is too old to answer', () => {
    beforeEach(() => {
      vi.mocked(getSceneClient).mockReturnValue({
        getDismissedHints: vi.fn(async () => {
          throw new Error('unknown method');
        }),
        dismissHint: vi.fn(async () => {
          throw new Error('unknown method');
        }),
      } as any);
    });

    it('should still keep it closed for this launch', async () => {
      await dismissHint('terrain.first-run');
      expect(await isHintDismissed('terrain.first-run')).toBe(true);
    });
  });

  describe('in the standalone inspector', () => {
    beforeEach(() => {
      vi.mocked(getSceneClient).mockReturnValue(undefined as any);
    });

    it('should keep it in local storage', async () => {
      expect(await isHintDismissed('terrain.first-run')).toBe(false);
      await dismissHint('terrain.first-run');
      expect(await isHintDismissed('terrain.first-run')).toBe(true);
    });
  });
});
