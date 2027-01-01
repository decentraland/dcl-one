import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ trashItem: vi.fn() }));

vi.mock('electron', () => ({ shell: { trashItem: mocks.trashItem } }));
vi.mock('electron-log/main', () => ({ default: { warn: vi.fn() } }));

import { trashItem } from '../src/modules/electron';

describe('trashItem', () => {
  beforeEach(() => {
    mocks.trashItem.mockReset();
  });

  it('should move the folder to the trash of the system', async () => {
    mocks.trashItem.mockResolvedValue(undefined);
    await trashItem('/data/My Levels/door');
    expect(mocks.trashItem).toHaveBeenCalledWith('/data/My Levels/door');
  });

  it('should fail when the system has none, instead of deleting it for good', async () => {
    mocks.trashItem.mockRejectedValue(new Error('no trash'));
    await expect(trashItem('/data/My Levels/door')).rejects.toThrow('no trash');
  });
});
