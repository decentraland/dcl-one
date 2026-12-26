import { describe, expect, it, vi } from 'vitest';

import { createFileSystemInterface } from './file-system-interface';
import type { Storage } from './storage/types';

describe('reading a folder', () => {
  it.each([
    ['.', ''],
    ['./assets', 'assets'],
    ['/assets', 'assets'],
    ['.editor/blueprints', '.editor/blueprints'],
  ])('should ask the storage for %s as "%s"', async (path, expected) => {
    const list = vi.fn(async () => []);
    await createFileSystemInterface({ list } as unknown as Storage).readdir(path);
    expect(list).toHaveBeenCalledWith(expected);
  });
});
