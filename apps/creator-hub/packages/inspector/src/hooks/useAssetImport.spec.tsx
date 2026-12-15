import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { importAsset } from '../redux/data-layer';
import type { ModelAsset } from '../components/ImportAsset/types';
import type * as Textures from '../components/ImportAsset/textures';
import { useAssetImport } from './useAssetImport';

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), resizeModelTextures: vi.fn() }));

vi.mock('../redux/hooks', () => ({
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: () => ({ basePath: '', assets: [] }),
}));
vi.mock('../components/ImportAsset/textures', async importOriginal => ({
  ...(await importOriginal<typeof Textures>()),
  resizeModelTextures: mocks.resizeModelTextures,
}));

const pngFile = () => new File([new Uint8Array([1, 2, 3])], 'thumbnail.png', { type: 'image/png' });

describe('useAssetImport', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mocks.resizeModelTextures.mockReset();
  });

  describe('when a validateFile option rejects the file', () => {
    it('should open the modal with the asset marked invalid', async () => {
      const validateFile = vi.fn().mockResolvedValue({ type: 'dimensions', message: 'not 16:9' });
      const { result } = renderHook(() => useAssetImport({ multiple: false, validateFile }));

      await act(async () => {
        await result.current.startImport([pngFile()]);
      });

      expect(validateFile).toHaveBeenCalledTimes(1);
      expect(result.current.isModalOpen).toBe(true);
      expect(result.current.areAssetsValid).toBe(false);
      expect(result.current.pendingAssets[0].error).toEqual({
        type: 'dimensions',
        message: 'not 16:9',
      });
    });
  });

  describe('when a validateFile option accepts the file', () => {
    it('should keep the asset valid', async () => {
      const validateFile = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() => useAssetImport({ multiple: false, validateFile }));

      await act(async () => {
        await result.current.startImport([pngFile()]);
      });

      expect(result.current.isModalOpen).toBe(true);
      expect(result.current.areAssetsValid).toBe(true);
    });
  });

  describe('when the file already failed the built-in checks', () => {
    it('should not run validateFile on it', async () => {
      const validateFile = vi.fn();
      const { result } = renderHook(() => useAssetImport({ multiple: false, validateFile }));

      await act(async () => {
        await result.current.startImport([new File([], 'thumbnail.png.exe')]);
      });

      expect(validateFile).not.toHaveBeenCalled();
      expect(result.current.areAssetsValid).toBe(false);
    });
  });

  describe('when the import is confirmed', () => {
    const glb = (name: string, bytes: number[]) => new File([new Uint8Array(bytes)], name);
    const model = (blob: File, textures: number): ModelAsset => ({
      blob,
      name: 'rock',
      extension: 'glb',
      gltf: {} as ModelAsset['gltf'],
      buffers: [],
      images: [],
      textureIssues: Array.from({ length: textures }, () => ({
        name: 'image 0',
        width: 2048,
        height: 2048,
        fitWidth: 1024,
        fitHeight: 1024,
      })),
    });
    const importedContent = () =>
      mocks.dispatch.mock.calls
        .map(([action]) => action)
        .find(action => action.type === importAsset.type)?.payload.content as Map<
        string,
        Uint8Array
      >;

    const submit = async (asset: ModelAsset) => {
      const { result } = renderHook(() => useAssetImport());
      await act(async () => {
        await result.current.submitImport([asset]);
      });
    };

    describe('and a model has textures that break the size constraints', () => {
      it('should import the model with its textures resized', async () => {
        const original = model(glb('rock.glb', [1, 2, 3]), 1);
        mocks.resizeModelTextures.mockResolvedValue({
          ...original,
          blob: glb('rock.glb', [9, 9]),
        });

        await submit(original);

        expect(mocks.resizeModelTextures).toHaveBeenCalledWith(original);
        expect([...importedContent().get('rock.glb')!]).toEqual([9, 9]);
      });

      it('should import the model as it was dropped when the resize fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.resizeModelTextures.mockRejectedValue(new Error('no canvas'));

        await submit(model(glb('rock.glb', [1, 2, 3]), 1));

        expect([...importedContent().get('rock.glb')!]).toEqual([1, 2, 3]);
      });
    });

    describe('and the textures of a model all fit', () => {
      it('should import the model untouched', async () => {
        await submit(model(glb('rock.glb', [1, 2, 3]), 0));

        expect(mocks.resizeModelTextures).not.toHaveBeenCalled();
        expect([...importedContent().get('rock.glb')!]).toEqual([1, 2, 3]);
      });
    });
  });
});
