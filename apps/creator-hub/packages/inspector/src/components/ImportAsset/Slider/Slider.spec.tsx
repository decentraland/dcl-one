import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { Asset, ModelAsset } from '../types';
import { Slider } from './Slider';

type PreviewProps = { value: File; queued?: boolean; onScreenshot: (thumbnail?: string) => void };

const previews = vi.hoisted(() => ({
  props: new Map<string, PreviewProps>(),
  queuedByFile: new Map<File, boolean | undefined>(),
  mounts: [] as string[],
  isEmote: vi.fn(),
}));

vi.mock('../../AssetPreview', async () => {
  const { useEffect } = await import('react');
  return {
    AssetPreview: (props: PreviewProps) => {
      previews.props.set(props.value.name, props);
      previews.queuedByFile.set(props.value, props.queued);
      useEffect(() => {
        previews.mounts.push(props.value.name);
      }, []);
      return null;
    },
  };
});
vi.mock('../../AssetPreview/utils', () => ({ isEmote: previews.isEmote }));

const model = (index: number): Asset => ({
  blob: new File([], `model-${index}.glb`),
  name: `model-${index}`,
  extension: 'glb',
});

const loading = () => [...previews.props.values()].filter($ => !$.queued).map($ => $.value.name);

describe('Slider', () => {
  let onSubmit: Mock;
  let onCancel: Mock;

  const slider = (assets: Asset[], isImporting = false, textureToolsDownloadMb?: number) => (
    <Slider
      assets={assets}
      onSubmit={onSubmit}
      onCancel={onCancel}
      isNameAvailable={() => true}
      isImporting={isImporting}
      textureToolsDownloadMb={textureToolsDownloadMb}
    />
  );

  const renderSlider = async (assets: Asset[]) => {
    const view = render(slider(assets));
    await act(() => vi.advanceTimersByTimeAsync(0));
    return view;
  };

  const report = (name: string, thumbnail?: string) =>
    act(async () => previews.props.get(name)!.onScreenshot(thumbnail));

  const importButton = () => screen.getByRole('button', { name: /import/i });

  beforeEach(() => {
    vi.useFakeTimers();
    previews.props.clear();
    previews.queuedByFile.clear();
    previews.mounts.length = 0;
    previews.isEmote.mockReset().mockResolvedValue(false);
    onSubmit = vi.fn();
    onCancel = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe('when the files are still being checked', () => {
    let signals: AbortSignal[];

    beforeEach(() => {
      signals = [];
      previews.isEmote.mockImplementation((_file: File, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise(() => {});
      });
    });

    it('should say so in place of the import option', () => {
      render(slider([model(0)]));

      expect(screen.getByText('Checking files…')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /import/i })).toBeNull();
    });

    it('should offer to cancel', () => {
      render(slider([model(0)]));

      act(() => screen.getByRole('button', { name: 'Cancel' }).click());

      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it('should abort the checks when the dialog closes', () => {
      const { unmount } = render(slider([model(0), model(1)]));
      expect(signals.map($ => $.aborted)).toEqual([false, false]);

      unmount();

      expect(signals.map($ => $.aborted)).toEqual([true, true]);
    });
  });

  describe('when the files cannot be checked', () => {
    it('should offer them as ordinary models instead of waiting forever', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      previews.isEmote.mockRejectedValue(new Error('no WebGL'));

      await renderSlider([model(0)]);

      expect(screen.queryByText('Checking files…')).toBeNull();
      expect(importButton()).toBeTruthy();
    });
  });

  describe('when more models are imported than previews may load at once', () => {
    const assets = Array.from({ length: 8 }, (_, index) => model(index));

    it('should load the first six and hold the others back', async () => {
      await renderSlider(assets);

      expect(loading()).toEqual(assets.slice(0, 6).map($ => $.blob.name));
    });

    it('should start the next one when a preview reports back', async () => {
      await renderSlider(assets);

      await report('model-0.glb', 'data:image/png;base64,zero');

      expect(loading()).toContain('model-6.glb');
      expect(loading()).not.toContain('model-7.glb');
    });
  });

  describe('when a slide past the first six is on screen', () => {
    it('should load its preview before the ones ahead of it in the list', async () => {
      const assets = Array.from({ length: 9 }, (_, index) => model(index));
      await renderSlider(assets);
      for (let next = 0; next < 8; next++) {
        act(() => screen.getByRole('button', { name: 'Next asset' }).click());
      }

      await report('model-0.glb', 'data:image/png;base64,zero');

      expect(loading()).toContain('model-8.glb');
      expect(loading()).not.toContain('model-6.glb');
    });
  });

  describe('when an import fails and the dialog shows the assets again', () => {
    it('should keep the previews it had instead of loading them all over', async () => {
      const assets = Array.from({ length: 8 }, (_, index) => model(index));
      const { rerender } = await renderSlider(assets);
      await report('model-0.glb', 'data:image/png;base64,zero');
      const mounted = previews.mounts.length;

      rerender(slider(assets, true));
      expect(screen.getByText('Importing…')).toBeTruthy();
      rerender(slider(assets, false));

      expect(previews.mounts).toHaveLength(mounted);
      expect(loading()).toHaveLength(7);
    });
  });

  describe('when two files of the import have the same name', () => {
    it('should hold each of them to the limit of previews on its own', async () => {
      const assets = Array.from({ length: 7 }, () => model(0));
      await renderSlider(assets);

      const queued = [...previews.queuedByFile.values()];
      expect(queued).toHaveLength(7);
      expect(queued.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('when the import is confirmed before the preview of an avatar animation has reported', () => {
    const assets = [model(0), model(1)];

    beforeEach(() => {
      previews.isEmote.mockImplementation(async (file: File) => file.name === 'model-1.glb');
    });

    it('should wait for that preview, and say it is importing', async () => {
      await renderSlider(assets);

      act(() => importButton().click());

      expect(onSubmit).not.toHaveBeenCalled();
      expect(screen.getByText('Importing…')).toBeTruthy();
    });

    it('should import with its picture once it reports, without waiting for the other models', async () => {
      await renderSlider(assets);
      act(() => importButton().click());

      await report('model-1.glb', 'data:image/png;base64,one');

      expect(onSubmit).toHaveBeenCalledWith([
        expect.objectContaining({ name: 'model-0', thumbnail: undefined }),
        expect.objectContaining({ name: 'model-1_emote', thumbnail: 'data:image/png;base64,one' }),
      ]);
    });

    it('should still offer to cancel while it waits', async () => {
      await renderSlider(assets);
      act(() => importButton().click());

      act(() => screen.getByRole('button', { name: 'Cancel' }).click());

      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });

  describe('when a model has textures that break the size constraints', () => {
    const oversized = (index: number, textures: number): Asset => ({
      ...model(index),
      gltf: {} as ModelAsset['gltf'],
      buffers: [],
      images: [],
      textureIssues: Array.from({ length: textures }, (_, texture) => ({
        name: `image ${texture}`,
        width: 2048,
        height: 2048,
        fitWidth: 1024,
        fitHeight: 1024,
      })),
    });

    it('should warn that the import resizes them, beside the import option', async () => {
      await renderSlider([oversized(0, 2)]);

      expect(
        screen.getByText(
          '2 textures of this model will be resized on import: each side of a texture must be a power of two, 1024 px at most.',
        ),
      ).toBeTruthy();
      expect(importButton()).toBeTruthy();
    });

    it('should count the textures and their models when several assets are imported', async () => {
      await renderSlider([oversized(0, 2), model(1), oversized(2, 1)]);

      expect(screen.getByText(/^3 textures of 2 models will be resized on import/)).toBeTruthy();
    });

    it('should say on the slide of each such model that its textures will be resized', async () => {
      await renderSlider([oversized(0, 2), model(1), oversized(2, 1)]);

      expect(screen.getByText('2 textures of this model will be resized')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Next asset'));
      expect(screen.queryByText(/of this model will be resized$/)).toBeNull();
      fireEvent.click(screen.getByLabelText('Next asset'));
      expect(screen.getByText('1 texture of this model will be resized')).toBeTruthy();
    });

    it('should say that the import downloads the tools first when the host lacks them', async () => {
      render(slider([oversized(0, 1)], false, 20));
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(
        screen.getByText(/The import first downloads the optimizer tools \(about 20 MB\)\.$/),
      ).toBeTruthy();
    });

    it('should hand the model to the import with the textures it named', async () => {
      await renderSlider([oversized(0, 1)]);

      act(() => importButton().click());

      expect(onSubmit).toHaveBeenCalledWith([
        expect.objectContaining({ textureIssues: [expect.objectContaining({ fitWidth: 1024 })] }),
      ]);
    });
  });

  describe('when no model has textures to resize', () => {
    it('should show no warning', async () => {
      await renderSlider([model(0)]);

      expect(screen.queryByText(/will be resized on import/)).toBeNull();
    });
  });

  describe('when the import is confirmed before every preview has reported', () => {
    it('should go ahead at once with the thumbnails it has', async () => {
      const assets = [model(0), model(1)];
      await renderSlider(assets);
      await report('model-0.glb', 'data:image/png;base64,zero');

      act(() => importButton().click());

      expect(onSubmit).toHaveBeenCalledWith([
        expect.objectContaining({ name: 'model-0', thumbnail: 'data:image/png;base64,zero' }),
        expect.objectContaining({ name: 'model-1', thumbnail: undefined }),
      ]);
    });
  });
});
