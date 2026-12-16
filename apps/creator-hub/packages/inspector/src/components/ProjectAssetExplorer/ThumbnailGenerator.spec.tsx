import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { ThumbnailGenerator } from './ThumbnailGenerator';

const mocks = vi.hoisted(() => ({
  engine: vi.fn(),
  loadModelContainer: vi.fn(),
  isEmoteContainer: vi.fn(),
  getAssetData: vi.fn(),
  dispatch: vi.fn(),
  scene: {
    whenReadyAsync: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
  },
}));

vi.mock('@babylonjs/core/Engines/engine', () => ({
  Engine: class {
    constructor(...args: unknown[]) {
      mocks.engine(...args);
    }
    dispose() {}
  },
}));
vi.mock('@babylonjs/loaders/glTF', () => ({}));
vi.mock('../AssetPreview/emote', () => ({ isEmoteContainer: mocks.isEmoteContainer }));
vi.mock('../AssetBrowserPreview/gltfResolver', () => ({
  loadModelContainer: mocks.loadModelContainer,
  createLocalResolver: (path: string) => `resolver for ${path}`,
}));
vi.mock('../AssetBrowserPreview/modelScene', () => ({
  createPreviewScene: () => ({ scene: mocks.scene, camera: {} }),
  frameCamera: vi.fn(),
  isColliderMesh: (mesh: { name: string }) => mesh.name.includes('collider'),
}));
vi.mock('../../redux/data-layer', () => ({
  getDataLayerInterface: () => ({ getAssetData: mocks.getAssetData }),
  saveThumbnail: (payload: unknown) => ({ type: 'saveThumbnail', payload }),
}));
vi.mock('../../redux/hooks', () => ({ useAppDispatch: () => mocks.dispatch }));

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function fakeContainer(overrides: Record<string, unknown> = {}) {
  return {
    meshes: [{ name: 'body', isVisible: true, getTotalVertices: () => 12 }],
    animationGroups: [],
    transformNodes: [],
    addAllToScene: vi.fn(),
    removeAllFromScene: vi.fn(),
    dispose: vi.fn(),
    ...overrides,
  };
}

describe('ThumbnailGenerator', () => {
  let onProcessed: Mock;

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    HTMLCanvasElement.prototype.toDataURL = vi.fn().mockReturnValue(PNG);
    mocks.engine.mockReset();
    mocks.loadModelContainer.mockReset();
    mocks.isEmoteContainer.mockReset().mockReturnValue(false);
    mocks.getAssetData.mockReset().mockResolvedValue({ data: new Uint8Array([1, 2, 3]) });
    mocks.dispatch.mockReset();
    mocks.scene.whenReadyAsync.mockReset().mockResolvedValue(undefined);
    mocks.scene.render.mockReset();
    mocks.scene.dispose.mockReset();
    onProcessed = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const renderQueue = (queue: string[]) =>
    render(
      <ThumbnailGenerator
        queue={queue}
        versions={{}}
        onProcessed={onProcessed}
      />,
    );

  describe('when a queued model loads', () => {
    beforeEach(() => {
      mocks.loadModelContainer.mockResolvedValue(fakeContainer());
    });

    it('should read it through the data layer and resolve its textures from its own folder', async () => {
      renderQueue(['assets/Models/tree.glb']);
      await waitFor(() => expect(onProcessed).toHaveBeenCalled());
      expect(mocks.getAssetData).toHaveBeenCalledWith({ path: 'assets/Models/tree.glb' });
      expect(mocks.loadModelContainer).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Blob),
        'glb',
        'resolver for assets/Models/tree.glb',
      );
    });

    it('should save the rendered thumbnail and report success', async () => {
      renderQueue(['assets/Models/tree.glb']);
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/tree.glb', true, 0),
      );
      expect(mocks.dispatch).toHaveBeenCalledWith({
        type: 'saveThumbnail',
        payload: { path: 'Models/tree.glb', content: expect.any(Uint8Array) },
      });
    });

    it('should release the model once it has been drawn', async () => {
      const container = fakeContainer();
      mocks.loadModelContainer.mockResolvedValue(container);
      renderQueue(['assets/Models/tree.glb']);
      await waitFor(() => expect(onProcessed).toHaveBeenCalled());
      expect(container.removeAllFromScene).toHaveBeenCalled();
      expect(container.dispose).toHaveBeenCalled();
    });
  });

  describe('when a queued model cannot be loaded', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      mocks.loadModelContainer.mockRejectedValue(new Error('/images/0/uri: ../x.png is invalid'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should try it three times before reporting it as processed without a thumbnail', async () => {
      renderQueue(['assets/Models/broken.glb']);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1);
      expect(onProcessed).not.toHaveBeenCalled();

      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(2);
      expect(onProcessed).not.toHaveBeenCalled();

      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(3);
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/broken.glb', false, 0);
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalled();
    });

    it('should save the thumbnail of a model that loads on a later try', async () => {
      mocks.loadModelContainer
        .mockReset()
        .mockRejectedValueOnce(new Error('the data layer is busy'))
        .mockResolvedValue(fakeContainer());
      renderQueue(['assets/Models/tree.glb']);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(onProcessed).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(3_000));

      expect(onProcessed).toHaveBeenCalledTimes(1);
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/tree.glb', true, 0);
      expect(mocks.dispatch).toHaveBeenCalledWith({
        type: 'saveThumbnail',
        payload: { path: 'Models/tree.glb', content: expect.any(Uint8Array) },
      });
    });

    it('should draw the models not tried yet before trying it again', async () => {
      mocks.loadModelContainer
        .mockReset()
        .mockRejectedValueOnce(new Error('the data layer is busy'))
        .mockResolvedValue(fakeContainer());
      renderQueue(['assets/Models/first.glb', 'assets/Models/second.glb']);
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(onProcessed).toHaveBeenCalledTimes(1);
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/second.glb', true, 0);
    });
  });

  describe('when the queue drops the model being drawn and lists it again', () => {
    it('should not draw it a second time', async () => {
      let finish: (container: unknown) => void = () => {};
      mocks.loadModelContainer.mockImplementationOnce(
        () => new Promise(resolve => (finish = resolve)),
      );
      const { rerender } = renderQueue(['assets/Models/tree.glb']);
      await waitFor(() => expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1));
      for (const queue of [[], ['assets/Models/tree.glb']]) {
        rerender(
          <ThumbnailGenerator
            queue={queue}
            versions={{}}
            onProcessed={onProcessed}
          />,
        );
      }

      finish(fakeContainer());
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/tree.glb', true, 0),
      );
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1);
      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a model is imported again while its earlier file is being drawn', () => {
    const ROCK = 'assets/Models/rock.glb';
    let finishEarlier: (container: unknown) => void;
    let rerender: ReturnType<typeof render>['rerender'];

    const atVersion = (version: number, queue = [ROCK]) => (
      <ThumbnailGenerator
        queue={queue}
        versions={{ [ROCK]: version }}
        onProcessed={onProcessed}
      />
    );

    beforeEach(async () => {
      mocks.loadModelContainer
        .mockImplementationOnce(() => new Promise(resolve => (finishEarlier = resolve)))
        .mockResolvedValue(fakeContainer());
      ({ rerender } = render(atVersion(1)));
      await waitFor(() => expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1));
    });

    it('should drop the earlier picture and draw the new file', async () => {
      rerender(atVersion(2));
      finishEarlier(fakeContainer());

      await waitFor(() => expect(onProcessed).toHaveBeenCalledWith(ROCK, true, 2));
      expect(onProcessed).toHaveBeenCalledTimes(1);
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(2);
      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    });

    it('should leave the picture the import came with alone', async () => {
      rerender(atVersion(2, []));
      const earlier = fakeContainer();
      finishEarlier(earlier);

      await waitFor(() => expect(earlier.dispose).toHaveBeenCalled());
      await act(() => new Promise(resolve => setTimeout(resolve, 0)));
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(onProcessed).not.toHaveBeenCalled();
    });
  });

  describe('when a model that was given up on is queued again', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      mocks.loadModelContainer.mockRejectedValue(new Error('corrupt glb'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should try it three times again, the first at once', async () => {
      const { rerender } = renderQueue(['assets/Models/broken.glb']);
      for (const wait of [0, 3_000, 6_000]) await act(() => vi.advanceTimersByTimeAsync(wait));
      expect(onProcessed).toHaveBeenCalledTimes(1);
      rerender(
        <ThumbnailGenerator
          queue={[]}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );
      mocks.loadModelContainer.mockClear();

      rerender(
        <ThumbnailGenerator
          queue={['assets/Models/broken.glb']}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1);

      for (const wait of [3_000, 6_000]) await act(() => vi.advanceTimersByTimeAsync(wait));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(3);
      expect(onProcessed).toHaveBeenCalledTimes(2);
    });
  });

  describe('when the browser takes the WebGL context away', () => {
    const loseContext = (container: HTMLElement) =>
      act(() => {
        container.querySelector('canvas')!.dispatchEvent(new Event('webglcontextlost'));
      });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should start over on a new canvas and draw the model in hand again', async () => {
      mocks.loadModelContainer
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValue(fakeContainer());
      const { container } = renderQueue(['assets/Models/tree.glb']);
      await act(() => vi.advanceTimersByTimeAsync(0));
      const lost = container.querySelector('canvas')!;

      loseContext(container);
      await act(() => vi.advanceTimersByTimeAsync(3_000));

      expect(onProcessed).toHaveBeenCalledWith('assets/Models/tree.glb', true, 0);
      expect(container.querySelector('canvas')).not.toBe(lost);
      expect(mocks.engine).toHaveBeenCalledTimes(2);
    });

    it('should give up on a model that loses the context on every try, and draw the others', async () => {
      mocks.loadModelContainer.mockImplementation((_scene, _blob, _extension, resolver) =>
        resolver === 'resolver for assets/Models/poison.glb'
          ? new Promise(() => {})
          : Promise.resolve(fakeContainer()),
      );
      const { container, rerender } = renderQueue(['assets/Models/poison.glb']);

      for (let lost = 0; lost < 3; lost++) {
        await act(() => vi.advanceTimersByTimeAsync(6_000));
        loseContext(container);
      }
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/poison.glb', false, 0);

      rerender(
        <ThumbnailGenerator
          queue={['assets/Models/tree.glb']}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/tree.glb', true, 0);
    });

    it('should not count a loss against a model that only waits for its retry', async () => {
      mocks.loadModelContainer
        .mockRejectedValueOnce(new Error('the data layer is busy'))
        .mockResolvedValue(fakeContainer());
      const { container } = renderQueue(['assets/Models/tree.glb']);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1);

      for (let lost = 0; lost < 2; lost++) loseContext(container);
      await act(() => vi.advanceTimersByTimeAsync(3_000));

      expect(onProcessed).toHaveBeenCalledTimes(1);
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/tree.glb', true, 0);
    });

    it('should count one failed try when the drawing also fails before the new canvas is in place', async () => {
      let failDrawing: (error: Error) => void = () => {};
      mocks.loadModelContainer
        .mockRejectedValueOnce(new Error('the data layer is busy'))
        .mockRejectedValueOnce(new Error('the data layer is busy'))
        .mockImplementationOnce(() => new Promise((_, reject) => (failDrawing = reject)));
      const { container } = renderQueue(['assets/Models/tree.glb']);
      for (const wait of [0, 3_000, 6_000]) await act(() => vi.advanceTimersByTimeAsync(wait));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(3);

      // `act` commits the new canvas only once this callback ends, after the rejection is handled.
      await act(async () => {
        container.querySelector('canvas')!.dispatchEvent(new Event('webglcontextlost'));
        failDrawing(new Error('the context is gone'));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(onProcessed).toHaveBeenCalledTimes(1);
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/tree.glb', false, 0);
    });

    it('should stop for the session once the context keeps going with nothing drawn in between', async () => {
      mocks.loadModelContainer.mockImplementation(() => new Promise(() => {}));
      const queue = ['assets/Models/a.glb', 'assets/Models/b.glb'];
      const { container } = renderQueue(queue);

      for (let lost = 0; lost < 4; lost++) loseContext(container);
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(console.error).toHaveBeenCalled();
      expect(mocks.engine).toHaveBeenCalledTimes(4);
    });

    it('should count the losses again from none once a thumbnail was drawn', async () => {
      mocks.loadModelContainer.mockResolvedValue(fakeContainer());
      const { container, rerender } = renderQueue([]);
      for (let model = 0; model < 5; model++) {
        loseContext(container);
        rerender(
          <ThumbnailGenerator
            queue={[`assets/Models/${model}.glb`]}
            versions={{}}
            onProcessed={onProcessed}
          />,
        );
        await act(() => vi.advanceTimersByTimeAsync(0));
        rerender(
          <ThumbnailGenerator
            queue={[]}
            versions={{}}
            onProcessed={onProcessed}
          />,
        );
      }

      expect(onProcessed).toHaveBeenCalledTimes(5);
      expect(onProcessed).not.toHaveBeenCalledWith(expect.anything(), false, 0);
    });
  });

  describe('when a queued model is an avatar animation', () => {
    beforeEach(() => {
      mocks.isEmoteContainer.mockReturnValue(true);
      mocks.loadModelContainer.mockResolvedValue(fakeContainer());
    });

    it('should report it as processed without a thumbnail', async () => {
      renderQueue(['assets/Models/dance.glb']);
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/dance.glb', false, 0),
      );
      expect(mocks.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('when a queued model has only collider geometry', () => {
    beforeEach(() => {
      mocks.loadModelContainer.mockResolvedValue(
        fakeContainer({
          meshes: [{ name: 'box_collider', isVisible: true, getTotalVertices: () => 8 }],
        }),
      );
    });

    it('should report it as processed without a thumbnail', async () => {
      renderQueue(['assets/Models/invisible.glb']);
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/invisible.glb', false, 0),
      );
      expect(mocks.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('when the queue moves on before a model has finished loading', () => {
    it('should finish that load before starting the next one', async () => {
      let finishFirst: (container: unknown) => void = () => {};
      mocks.loadModelContainer
        .mockImplementationOnce(() => new Promise(resolve => (finishFirst = resolve)))
        .mockResolvedValue(fakeContainer());
      const { rerender } = renderQueue(['assets/Models/first.glb', 'assets/Models/second.glb']);
      await waitFor(() => expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1));

      rerender(
        <ThumbnailGenerator
          queue={['assets/Models/second.glb']}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1);

      finishFirst(fakeContainer());
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/second.glb', true, 0),
      );
      expect(onProcessed).not.toHaveBeenCalledWith('assets/Models/first.glb', expect.anything(), 0);
    });

    it('should still save the thumbnail it rendered', async () => {
      let finishFirst: (container: unknown) => void = () => {};
      mocks.loadModelContainer
        .mockImplementationOnce(() => new Promise(resolve => (finishFirst = resolve)))
        .mockResolvedValue(fakeContainer());
      const { rerender } = renderQueue(['assets/Models/first.glb', 'assets/Models/second.glb']);
      await waitFor(() => expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1));
      rerender(
        <ThumbnailGenerator
          queue={['assets/Models/second.glb']}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );

      finishFirst(fakeContainer());
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/second.glb', true, 0),
      );
      expect(mocks.dispatch).toHaveBeenCalledWith({
        type: 'saveThumbnail',
        payload: { path: 'Models/first.glb', content: expect.any(Uint8Array) },
      });
    });
  });

  describe('when a model takes longer than the timeout', () => {
    const flush = () => act(() => vi.advanceTimersByTimeAsync(0));

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should move on, and the late model should never reach the scene or the canvas', async () => {
      let finishFirst: (container: unknown) => void = () => {};
      const late = fakeContainer();
      mocks.loadModelContainer
        .mockImplementationOnce(() => new Promise(resolve => (finishFirst = resolve)))
        .mockResolvedValue(fakeContainer());
      const { rerender } = renderQueue(['assets/Models/slow.glb', 'assets/Models/next.glb']);

      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/next.glb', true, 0);
      expect(onProcessed).not.toHaveBeenCalledWith('assets/Models/slow.glb', expect.anything(), 0);
      rerender(
        <ThumbnailGenerator
          queue={[]}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );

      finishFirst(late);
      await flush();
      expect(late.addAllToScene).not.toHaveBeenCalled();
      expect(late.dispose).toHaveBeenCalled();
      expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);
      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    });

    it('should take a model stuck on its textures out of the scene before the next one starts', async () => {
      let texturesReady: () => void = () => {};
      const stuck = fakeContainer();
      mocks.loadModelContainer.mockResolvedValueOnce(stuck).mockResolvedValue(fakeContainer());
      mocks.scene.whenReadyAsync.mockImplementationOnce(
        () => new Promise<void>(resolve => (texturesReady = resolve)),
      );
      const { rerender } = renderQueue(['assets/Models/stuck.glb', 'assets/Models/next.glb']);
      await flush();
      expect(stuck.addAllToScene).toHaveBeenCalled();

      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(stuck.removeAllFromScene).toHaveBeenCalledTimes(1);
      expect(onProcessed).toHaveBeenCalledWith('assets/Models/next.glb', true, 0);
      rerender(
        <ThumbnailGenerator
          queue={[]}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );

      texturesReady();
      await flush();
      expect(mocks.scene.render).toHaveBeenCalledTimes(1);
      expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);
      expect(stuck.removeAllFromScene).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the generator unmounts while a model is loading', () => {
    it('should tear the scene down only after that load ends, and save nothing for it', async () => {
      let finish: (container: unknown) => void = () => {};
      const container = fakeContainer();
      mocks.loadModelContainer.mockImplementationOnce(
        () => new Promise(resolve => (finish = resolve)),
      );
      const { unmount } = renderQueue(['assets/Models/tree.glb']);
      await waitFor(() => expect(mocks.loadModelContainer).toHaveBeenCalledTimes(1));

      unmount();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mocks.scene.dispose).not.toHaveBeenCalled();

      finish(container);
      await waitFor(() => expect(mocks.scene.dispose).toHaveBeenCalled());
      expect(container.addAllToScene).not.toHaveBeenCalled();
      expect(container.dispose).toHaveBeenCalled();
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(onProcessed).not.toHaveBeenCalled();
    });
  });

  describe('when the browser refuses a WebGL context', () => {
    beforeEach(() => {
      mocks.engine.mockImplementation(() => {
        throw new Error('WebGL not supported');
      });
    });

    it('should report every queued model as processed without loading any of them', async () => {
      const { rerender } = renderQueue(['assets/Models/a.glb', 'assets/Models/b.glb']);
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/a.glb', false, 0),
      );
      rerender(
        <ThumbnailGenerator
          queue={['assets/Models/b.glb']}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/b.glb', false, 0),
      );
      expect(mocks.getAssetData).not.toHaveBeenCalled();
      expect(mocks.loadModelContainer).not.toHaveBeenCalled();
    });

    it('should log the problem once rather than once per model', async () => {
      const { rerender } = renderQueue(['assets/Models/a.glb', 'assets/Models/b.glb']);
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/a.glb', false, 0),
      );
      rerender(
        <ThumbnailGenerator
          queue={['assets/Models/b.glb']}
          versions={{}}
          onProcessed={onProcessed}
        />,
      );
      await waitFor(() =>
        expect(onProcessed).toHaveBeenCalledWith('assets/Models/b.glb', false, 0),
      );
      expect(console.error).toHaveBeenCalledTimes(1);
    });
  });
});
