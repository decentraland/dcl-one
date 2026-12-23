import { vi } from 'vitest';

import { dataLayerFor, hasSceneFile } from './active';

const host = vi.hoisted(() => ({
  importAsset: vi.fn(async () => ({})),
  removeFiles: vi.fn(async () => ({})),
  getUndoRedoState: vi.fn(async () => ({ canUndo: false, canRedo: false })),
}));

vi.mock('../../redux/data-layer', async original => ({
  ...(await original<object>()),
  getDataLayerInterface: () => host,
}));

describe('when a tool saves a file the list of assets does not have yet', () => {
  const path = 'assets/blocks/block-1.glb';

  beforeEach(() =>
    dataLayerFor().importAsset({
      content: new Map([[path, new Uint8Array()]]),
      basePath: '',
      assetPackageName: '',
    }),
  );

  it('should count as a file of the scene', () => {
    expect(hasSceneFile(path, false)).toBe(true);
    expect(hasSceneFile('assets/blocks/other.glb', false)).toBe(false);
  });

  it('should go by the list once that has it', () => {
    expect(hasSceneFile(path, true)).toBe(true);
    expect(hasSceneFile(path, false)).toBe(false);
  });

  it('should be missing again once the tool deletes it', async () => {
    await dataLayerFor().removeFiles({ filePaths: [path] });
    expect(hasSceneFile(path, false)).toBe(false);
  });
});
