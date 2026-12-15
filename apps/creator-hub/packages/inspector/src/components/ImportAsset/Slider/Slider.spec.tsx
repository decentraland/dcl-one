import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { Asset } from '../types';
import { Slider } from './Slider';

type PreviewProps = { value: File; queued?: boolean; onScreenshot: (thumbnail?: string) => void };

const previews = vi.hoisted(() => ({ props: new Map<string, PreviewProps>() }));

vi.mock('../../AssetPreview', () => ({
  AssetPreview: (props: PreviewProps) => {
    previews.props.set(props.value.name, props);
    return null;
  },
}));
vi.mock('../../AssetPreview/utils', () => ({ isEmote: async () => false }));

const model = (index: number): Asset => ({
  blob: new File([], `model-${index}.glb`),
  name: `model-${index}`,
  extension: 'glb',
});

const loading = () => [...previews.props.values()].filter($ => !$.queued).map($ => $.value.name);

describe('Slider', () => {
  let onSubmit: Mock;

  const renderSlider = async (assets: Asset[]) => {
    render(
      <Slider
        assets={assets}
        onSubmit={onSubmit}
        onCancel={() => {}}
        isNameAvailable={() => true}
      />,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
  };

  const report = (name: string, thumbnail?: string) =>
    act(async () => previews.props.get(name)!.onScreenshot(thumbnail));

  const importButton = () => screen.getByRole('button', { name: /import/i });

  beforeEach(() => {
    vi.useFakeTimers();
    previews.props.clear();
    onSubmit = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe('when the files are still being checked', () => {
    it('should say so in place of the import option', () => {
      render(
        <Slider
          assets={[model(0)]}
          onSubmit={onSubmit}
          onCancel={() => {}}
          isNameAvailable={() => true}
        />,
      );

      expect(screen.getByText('Checking files…')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /import/i })).toBeNull();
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
