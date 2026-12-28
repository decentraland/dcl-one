import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFlags } from '@dcl/feature-flags';

import { createTestStore } from '../../../../tests/utils/testStore';
import { FeatureFlag } from './types';
import { fetchFeatureFlags } from './slice';

vi.mock('@dcl/feature-flags', () => ({ fetchFlags: vi.fn() }));

describe('fetchFeatureFlags', () => {
  afterEach(() => {
    vi.mocked(fetchFlags).mockReset();
  });

  describe('when the flag service answers', () => {
    let store: ReturnType<typeof createTestStore>;

    beforeEach(async () => {
      vi.mocked(fetchFlags).mockResolvedValue({
        flags: { [FeatureFlag.ANALYTICS]: true },
        variants: {},
      });
      store = createTestStore();
      await store.dispatch(fetchFeatureFlags());
    });

    it("should ask only for the app's own namespace", () => {
      expect(fetchFlags).toHaveBeenCalledTimes(1);
      expect(fetchFlags).toHaveBeenCalledWith(
        expect.objectContaining({ applicationName: 'creatorhub' }),
      );
    });

    it('should store the flags it returned', () => {
      expect(store.getState().featureFlags.flags).toEqual({ [FeatureFlag.ANALYTICS]: true });
    });
  });
});
