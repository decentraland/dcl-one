import { vi } from 'vitest';

import { dataLayerFor, hasSceneFile } from './active';

const shown = vi.hoisted(() => ({ document: null as object | null }));
const host = vi.hoisted(() => ({
  importAsset: vi.fn(async () => ({})),
  removeFiles: vi.fn(async () => ({})),
  getUndoRedoState: vi.fn(async () => ({ canUndo: false, canRedo: false })),
}));

vi.mock('../../redux/data-layer', async original => ({
  ...(await original<object>()),
  getActiveDataLayer: () => shown.document ?? host,
}));

describe('when a tool opens in a blueprint', () => {
  afterEach(() => (shown.document = null));

  it('should save to the undo history of that one, also after the scene is back', async () => {
    const importAsset = vi.fn(async () => ({}));
    shown.document = { ...host, importAsset };
    const dataLayer = dataLayerFor();
    shown.document = null;
    await dataLayer.importAsset({ content: new Map(), basePath: '', assetPackageName: '' });
    expect(importAsset).toHaveBeenCalledOnce();
    expect(host.importAsset).not.toHaveBeenCalled();
  });
});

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
