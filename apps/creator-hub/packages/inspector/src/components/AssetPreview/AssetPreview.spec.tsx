import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { AssetPreview } from './AssetPreview';

const preview = vi.hoisted(() => ({
  props: null as {
    id?: string;
    onLoad?: () => void;
    onError?: (error: Error) => void;
    onUpdate?: () => void;
  } | null,
  frameIds: [] as string[],
  createController: vi.fn(),
  getScreenshot: vi.fn(),
  getMetrics: vi.fn(),
  getLength: vi.fn(),
  goTo: vi.fn(),
}));

vi.mock('../WearablePreview', () => ({
  WearablePreview: Object.assign(
    (props: NonNullable<typeof preview.props>) => {
      preview.props = props;
      preview.frameIds.push(props.id!);
      return <iframe />;
    },
    {
      createController: (id: string) => {
        preview.createController(id);
        return {
          scene: { getScreenshot: preview.getScreenshot, getMetrics: preview.getMetrics },
          emote: { getLength: preview.getLength, goTo: preview.goTo },
        };
      },
    },
  ),
}));

describe('AssetPreview', () => {
  let onScreenshot: Mock;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    preview.props = null;
    preview.frameIds.length = 0;
    preview.createController.mockReset();
    preview.getLength.mockReset().mockResolvedValue(2);
    preview.goTo.mockReset().mockResolvedValue(undefined);
    preview.getScreenshot.mockReset();
    preview.getMetrics.mockReset().mockResolvedValue({ triangles: 12 });
    onScreenshot = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const renderModel = () =>
    render(
      <AssetPreview
        value={new File([], 'model.glb')}
        onScreenshot={onScreenshot}
      />,
    );

  /** The preview component reporting that it sent the model to the frame. */
  const modelSent = () => preview.props!.onUpdate!();

  describe('when the preview renders the model and returns a screenshot', () => {
    it('should report the thumbnail it captured', async () => {
      preview.getScreenshot.mockResolvedValue('data:image/png;base64,thumbnail');
      renderModel();
      modelSent();

      await act(async () => {
        preview.props!.onLoad!();
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(onScreenshot).toHaveBeenCalledTimes(1);
      expect(onScreenshot).toHaveBeenCalledWith('data:image/png;base64,thumbnail');
    });
  });

  describe('when the preview has returned its screenshot', () => {
    it('should show the picture in place of the frame, which holds a WebGL context', async () => {
      preview.getScreenshot.mockResolvedValue('data:image/png;base64,thumbnail');
      const { container } = renderModel();
      modelSent();

      await act(async () => {
        preview.props!.onLoad!();
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(container.querySelector('iframe')).toBeNull();
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        'data:image/png;base64,thumbnail',
      );
    });
  });

  describe('when an avatar animation has an upper-case extension', () => {
    it.each(['DANCE.GLB', 'DANCE.GLTF'])(
      'should preview %s and report its thumbnail, which the import waits for',
      async name => {
        preview.getScreenshot.mockResolvedValue('data:image/png;base64,dance');
        const { container } = render(
          <AssetPreview
            value={new File([], name)}
            onScreenshot={onScreenshot}
            isEmote
          />,
        );
        expect(container.querySelector('iframe')).not.toBeNull();
        modelSent();

        await act(async () => {
          preview.props!.onLoad!();
          await vi.advanceTimersByTimeAsync(1000);
        });

        expect(onScreenshot).toHaveBeenCalledTimes(1);
        expect(onScreenshot).toHaveBeenCalledWith('data:image/png;base64,dance');
      },
    );
  });

  describe('when two files with the same name are previewed at once', () => {
    it('should give each its own frame and ask that frame for its picture', async () => {
      preview.getScreenshot.mockResolvedValue('data:image/png;base64,thumbnail');
      renderModel();
      const first = preview.props!;
      renderModel();
      const second = preview.props!;
      expect(new Set(preview.frameIds).size).toBe(2);

      await act(async () => {
        for (const { onUpdate, onLoad } of [first, second]) {
          onUpdate!();
          onLoad!();
        }
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(preview.createController.mock.calls).toEqual([[first.id], [second.id]]);
    });
  });

  describe('when the preview is queued', () => {
    const renderQueued = (queued: boolean) => (
      <AssetPreview
        value={new File([], 'model.glb')}
        onScreenshot={onScreenshot}
        queued={queued}
      />
    );

    it('should load no frame and not count the wait against it', async () => {
      const { container } = render(renderQueued(true));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      expect(container.querySelector('iframe')).toBeNull();
      expect(onScreenshot).not.toHaveBeenCalled();
    });

    it('should load the frame once its turn comes', async () => {
      const { container, rerender } = render(renderQueued(true));

      rerender(renderQueued(false));

      expect(container.querySelector('iframe')).not.toBeNull();
    });
  });

  describe('when the preview reports it could not render the model', () => {
    it('should report no thumbnail so the import can go ahead without one', async () => {
      renderModel();

      await act(async () => {
        preview.props!.onError!(new Error('could not load model'));
      });

      expect(onScreenshot).toHaveBeenCalledTimes(1);
      expect(onScreenshot).toHaveBeenCalledWith(undefined);
    });
  });

  describe('when taking the screenshot fails', () => {
    it('should report no thumbnail rather than leave the promise unhandled', async () => {
      preview.getScreenshot.mockRejectedValue(new Error('no renderer'));
      renderModel();
      modelSent();

      await act(async () => {
        preview.props!.onLoad!();
      });

      expect(onScreenshot).toHaveBeenCalledTimes(1);
      expect(onScreenshot).toHaveBeenCalledWith(undefined);
    });
  });

  describe('when the preview never responds, as a frame the browser refused to load (#1485)', () => {
    it('should report no thumbnail once it gives up, since nothing else can end the wait', async () => {
      renderModel();

      expect(onScreenshot).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      expect(onScreenshot).toHaveBeenCalledTimes(1);
      expect(onScreenshot).toHaveBeenCalledWith(undefined);
      expect(console.error).toHaveBeenCalled();
    });
  });

  describe('when the frame loads before the model has been sent', () => {
    it('should not screenshot that empty scene', async () => {
      preview.getScreenshot.mockResolvedValue('data:image/png;base64,empty');
      renderModel();

      await act(async () => {
        preview.props!.onLoad!();
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(preview.getScreenshot).not.toHaveBeenCalled();
      expect(onScreenshot).not.toHaveBeenCalled();
    });
  });

  describe('when a newer render replaces the scene being screenshotted', () => {
    it('should wait for the next load and report its thumbnail', async () => {
      preview.getScreenshot
        .mockRejectedValueOnce(new Error('The scene was disposed, a newer render has replaced it'))
        .mockResolvedValueOnce('data:image/png;base64,model');
      renderModel();
      modelSent();

      await act(async () => {
        preview.props!.onLoad!();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(onScreenshot).not.toHaveBeenCalled();

      await act(async () => {
        preview.props!.onLoad!();
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(onScreenshot).toHaveBeenCalledTimes(1);
      expect(onScreenshot).toHaveBeenCalledWith('data:image/png;base64,model');
    });
  });

  describe('when the frame reports its empty scene loaded before the model', () => {
    it('should skip that render and screenshot the model once it loads', async () => {
      preview.getMetrics
        .mockResolvedValueOnce({ triangles: 0 })
        .mockResolvedValueOnce({ triangles: 12 });
      preview.getScreenshot.mockResolvedValue('data:image/png;base64,model');
      renderModel();
      modelSent();

      await act(async () => {
        preview.props!.onLoad!();
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(preview.getScreenshot).not.toHaveBeenCalled();

      await act(async () => {
        preview.props!.onLoad!();
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(onScreenshot).toHaveBeenCalledTimes(1);
      expect(onScreenshot).toHaveBeenCalledWith('data:image/png;base64,model');
    });
  });
});
