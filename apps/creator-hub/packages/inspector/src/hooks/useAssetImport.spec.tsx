import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { modelImportStarted } from '../redux/app';
import { importAsset } from '../redux/data-layer';
import type { ModelAsset } from '../components/ImportAsset/types';
import type * as Textures from '../components/ImportAsset/textures';
import type * as Utils from '../components/ImportAsset/utils';
import { RESIZE_TIMEOUT_MS } from '../components/ImportAsset/textures';
import { useAssetImport } from './useAssetImport';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  resizeModelTextures: vi.fn(),
  getTextureTools: vi.fn(),
  processAssets: vi.fn(),
  pushNotification: vi.fn(),
}));

vi.mock('../redux/hooks', () => ({
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: () => ({ basePath: '', assets: [] }),
}));
vi.mock('./useSnackbar', () => ({
  useSnackbar: () => ({ pushNotification: mocks.pushNotification }),
}));
vi.mock('../components/ImportAsset/textures', async importOriginal => ({
  ...(await importOriginal<typeof Textures>()),
  resizeModelTextures: mocks.resizeModelTextures,
  getTextureTools: mocks.getTextureTools,
}));
vi.mock('../components/ImportAsset/utils', async importOriginal => {
  const actual = await importOriginal<typeof Utils>();
  mocks.processAssets.mockImplementation(actual.processAssets);
  return { ...actual, processAssets: mocks.processAssets };
});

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

      it('should import the model as it was dropped when the resize never answers', async () => {
        vi.useFakeTimers();
        try {
          vi.spyOn(console, 'error').mockImplementation(() => {});
          mocks.resizeModelTextures.mockReturnValue(new Promise(() => {}));
          const { result } = renderHook(() => useAssetImport());

          let importing: Promise<void> = Promise.resolve();
          act(() => {
            importing = result.current.submitImport([model(glb('rock.glb', [1, 2, 3]), 1)]);
          });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(RESIZE_TIMEOUT_MS);
            await importing;
          });

          expect([...importedContent().get('rock.glb')!]).toEqual([1, 2, 3]);
          expect(mocks.pushNotification).toHaveBeenCalledWith(
            'warning',
            expect.stringContaining('rock.glb'),
          );
          expect(result.current.isImporting).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it('should warn that the model kept its textures when the resize fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.resizeModelTextures.mockRejectedValue(new Error('no canvas'));

        await submit(model(glb('rock.glb', [1, 2, 3]), 1));

        expect(mocks.pushNotification).toHaveBeenCalledWith(
          'warning',
          expect.stringContaining('rock.glb'),
        );
      });

      it('should not warn when the resize works', async () => {
        const original = model(glb('rock.glb', [1, 2, 3]), 1);
        mocks.resizeModelTextures.mockResolvedValue(original);

        await submit(original);

        expect(mocks.pushNotification).not.toHaveBeenCalled();
      });

      it('should keep the dialog open when it is closed while the import runs', async () => {
        const original = model(glb('rock.glb', [1, 2, 3]), 1);
        let finishResize: (asset: ModelAsset) => void = () => {};
        mocks.resizeModelTextures.mockReturnValue(
          new Promise<ModelAsset>(resolve => (finishResize = resolve)),
        );
        mocks.processAssets.mockResolvedValueOnce([original]);
        const onCancel = vi.fn();
        const { result } = renderHook(() => useAssetImport({ onCancel }));
        await act(async () => {
          await result.current.startImport([original.blob]);
        });

        let importing: Promise<void> = Promise.resolve();
        act(() => {
          importing = result.current.submitImport([original]);
        });
        act(() => result.current.cancelImport());

        expect(result.current.isModalOpen).toBe(true);
        expect(onCancel).not.toHaveBeenCalled();
        await act(async () => {
          finishResize(original);
          await importing;
        });
        expect(result.current.isModalOpen).toBe(false);
      });
    });

    describe('and the preview of a model gave no picture', () => {
      const ROCK = 'assets/Models/rock/rock.glb';
      const importPayload = () =>
        mocks.dispatch.mock.calls
          .map(([action]) => action)
          .find(action => action.type === importAsset.type)?.payload;

      it('should ask for a thumbnail of the imported file', async () => {
        await submit(model(glb('rock.glb', [1]), 0));

        expect(importPayload().model).toEqual({ path: ROCK, drawThumbnail: true });
      });

      it('should ask for none when the preview did give one', async () => {
        await submit({
          ...model(glb('rock.glb', [1]), 0),
          thumbnail: 'data:image/png;base64,iVBORw0KGgo=',
        });

        expect(importPayload().model).toEqual({ path: ROCK, drawThumbnail: false });
      });

      it('should outdate the drawings of the file it replaces before it is written', async () => {
        await submit(model(glb('rock.glb', [1]), 0));

        const actions = mocks.dispatch.mock.calls.map(([action]) => action);
        const started = actions.findIndex($ => $.type === modelImportStarted.type);
        expect(actions[started].payload).toBe(ROCK);
        expect(started).toBeLessThan(actions.findIndex($ => $.type === importAsset.type));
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

  describe('when a dropped model has textures that break the size constraints', () => {
    const oversized: ModelAsset = {
      blob: new File([], 'rock.glb'),
      name: 'rock',
      extension: 'glb',
      gltf: {} as ModelAsset['gltf'],
      buffers: [],
      images: [],
      textureIssues: [
        { name: 'image 0', width: 2048, height: 2048, fitWidth: 1024, fitHeight: 1024 },
      ],
    };

    const start = async () => {
      mocks.processAssets.mockResolvedValueOnce([oversized]);
      const { result } = renderHook(() => useAssetImport());
      await act(async () => {
        await result.current.startImport([oversized.blob]);
      });
      return result.current;
    };

    it('should keep them to announce when the host has the tools to resize them', async () => {
      mocks.getTextureTools.mockResolvedValue({ installed: true, downloadSizeMb: 20 });

      const { pendingAssets, textureToolsDownloadMb } = await start();

      expect((pendingAssets[0] as ModelAsset).textureIssues).toHaveLength(1);
      expect(textureToolsDownloadMb).toBeUndefined();
    });

    it('should say how much the host downloads first when it lacks the tools', async () => {
      mocks.getTextureTools.mockResolvedValue({ installed: false, downloadSizeMb: 20 });

      const { textureToolsDownloadMb } = await start();

      expect(textureToolsDownloadMb).toBe(20);
    });

    it('should not ask the host when every texture fits', async () => {
      mocks.processAssets.mockResolvedValueOnce([{ ...oversized, textureIssues: [] }]);
      const { result } = renderHook(() => useAssetImport());
      await act(async () => {
        await result.current.startImport([oversized.blob]);
      });

      expect(mocks.getTextureTools).not.toHaveBeenCalled();
    });

    it('should announce none when no host can resize them', async () => {
      mocks.getTextureTools.mockResolvedValue(undefined);

      const { pendingAssets } = await start();

      expect((pendingAssets[0] as ModelAsset).textureIssues).toEqual([]);
    });
  });
});
