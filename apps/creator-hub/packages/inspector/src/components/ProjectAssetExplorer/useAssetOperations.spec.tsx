import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TreeNode } from './tree';
import { useAssetOperations } from './useAssetOperations';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  pushNotification: vi.fn(),
  sdkDispatch: vi.fn(),
  createOrReplace: vi.fn(),
  dataLayer: {
    getFiles: vi.fn(),
    getFile: vi.fn(),
    getFilesList: vi.fn(),
    importAsset: vi.fn(),
    removeAssets: vi.fn(),
  },
}));

vi.mock('../../redux/hooks', () => ({ useAppDispatch: () => mocks.dispatch }));
vi.mock('../../hooks/useSnackbar', () => ({
  useSnackbar: () => ({ pushNotification: mocks.pushNotification }),
}));
vi.mock('../../hooks/sdk/useSdk', () => ({
  useSdk: () => {
    // one entity shows the model of the file that can not be read
    const GltfContainer = { createOrReplace: mocks.createOrReplace };
    const other = { createOrReplace: vi.fn() };
    return {
      components: {
        GltfContainer,
        AudioSource: other,
        VideoPlayer: other,
        Material: other,
        Script: other,
        Actions: other,
        AvatarShape: other,
      },
      engine: {
        getEntitiesWith: (component: unknown) =>
          component === GltfContainer ? [[512, { src: 'assets/props/b.glb' }]] : [],
      },
      operations: { dispatch: mocks.sdkDispatch },
    };
  },
}));
vi.mock('../../redux/data-layer', () => ({
  getDataLayerInterface: () => mocks.dataLayer,
  getAssetCatalog: () => ({ type: 'getAssetCatalog' }),
  saveThumbnail: (payload: unknown) => ({ type: 'saveThumbnail', payload }),
}));
vi.mock('../../lib/data-layer/client/storage', () => ({ getStorage: () => undefined }));

const folder = (path: string, children: string[]): TreeNode =>
  ({ type: 'folder', name: path.split('/').pop(), children }) as unknown as TreeNode;
const asset = (path: string): TreeNode =>
  ({ type: 'asset', name: path.split('/').pop() }) as unknown as TreeNode;

describe('useAssetOperations', () => {
  const originalError = console.error;
  let tree: Map<string, TreeNode>;

  beforeEach(() => {
    console.error = () => {};
    tree = new Map<string, TreeNode>([
      ['assets', folder('assets', ['assets/props'])],
      ['assets/props', folder('assets/props', ['assets/props/a.glb', 'assets/props/b.glb'])],
      ['assets/props/a.glb', asset('assets/props/a.glb')],
      ['assets/props/b.glb', asset('assets/props/b.glb')],
    ]);
    mocks.dataLayer.getFilesList.mockResolvedValue({ files: [] });
    mocks.dataLayer.importAsset.mockResolvedValue({});
    mocks.dataLayer.removeAssets.mockImplementation(async ({ paths }: { paths: string[] }) => ({
      success: paths,
      failed: [],
    }));
  });

  afterEach(() => {
    console.error = originalError;
    vi.clearAllMocks();
  });

  const rename = async (path: string, newName: string) => {
    const { result } = renderHook(() =>
      useAssetOperations({ tree, thumbnails: [], virtualFolders: [] }),
    );
    let renamed: string | undefined;
    await act(async () => {
      renamed = await result.current.rename(path, newName);
    });
    return renamed;
  };

  describe('when a folder is renamed', () => {
    describe('and every file of it can be read', () => {
      beforeEach(() => {
        mocks.dataLayer.getFiles.mockResolvedValue({
          files: [
            { path: 'assets/props/a.glb', content: new Uint8Array([1]) },
            { path: 'assets/props/b.glb', content: new Uint8Array([2]) },
          ],
        });
      });

      it('should write every file under the new name and remove the old ones', async () => {
        expect(await rename('assets/props', 'items')).toBe('assets/items');

        const { content } = mocks.dataLayer.importAsset.mock.calls[0][0];
        expect(Array.from(content.keys())).toEqual(['assets/items/a.glb', 'assets/items/b.glb']);
        expect(mocks.dataLayer.removeAssets).toHaveBeenCalledWith(
          expect.objectContaining({ paths: ['assets/props/a.glb', 'assets/props/b.glb'] }),
        );
        expect(mocks.createOrReplace).toHaveBeenCalledWith(512, { src: 'assets/items/b.glb' });
        expect(mocks.pushNotification).not.toHaveBeenCalled();
      });
    });

    describe('and one file of it can not be read', () => {
      beforeEach(() => {
        mocks.dataLayer.getFiles.mockRejectedValue(
          new Error('The path assets/props/b.glb is outside the project folder'),
        );
      });

      it('should say it failed and leave every file and scene reference as it was', async () => {
        expect(await rename('assets/props', 'items')).toBeUndefined();

        expect(mocks.dataLayer.importAsset).not.toHaveBeenCalled();
        expect(mocks.dataLayer.removeAssets).not.toHaveBeenCalled();
        expect(mocks.createOrReplace).not.toHaveBeenCalled();
        expect(mocks.sdkDispatch).not.toHaveBeenCalled();
        expect(mocks.pushNotification).toHaveBeenCalledWith('error', 'Failed to rename props');
      });
    });
  });
});
