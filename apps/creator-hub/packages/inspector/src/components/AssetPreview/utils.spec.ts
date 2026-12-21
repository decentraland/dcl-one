import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isEmote } from './utils';

const babylon = vi.hoisted(() => ({
  loadAssetContainer: vi.fn(),
  engineError: undefined as Error | undefined,
  engine: vi.fn(),
  disposeEngine: vi.fn(),
}));

vi.mock('@babylonjs/core/Engines/engine', () => ({
  Engine: class {
    constructor(...args: unknown[]) {
      if (babylon.engineError) throw babylon.engineError;
      babylon.engine(...args);
    }
    dispose() {
      babylon.disposeEngine();
    }
  },
}));

vi.mock('@babylonjs/core/scene', () => ({
  Scene: class {
    dispose() {}
  },
}));

vi.mock('@babylonjs/core/Loading/sceneLoader', () => ({
  SceneLoader: { LoadAssetContainerAsync: babylon.loadAssetContainer },
}));

vi.mock('@babylonjs/loaders/glTF', () => ({}));

/** A loaded container rigged to the avatar armature, which is what makes a model an emote. */
const emoteContainer = {
  animationGroups: [{}],
  transformNodes: [{ name: 'Armature', getChildren: () => [{ name: 'Avatar_Head' }] }],
};

describe('isEmote', () => {
  let model: File;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:model');
    globalThis.URL.revokeObjectURL = vi.fn();
    babylon.loadAssetContainer.mockReset();
    babylon.engineError = undefined;
    babylon.engine.mockReset();
    babylon.disposeEngine.mockReset();
    model = new File([], 'model.glb');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('when the model loads and is rigged to the avatar armature', () => {
    it('should be an emote', async () => {
      babylon.loadAssetContainer.mockResolvedValue(emoteContainer);

      await expect(isEmote(model)).resolves.toBe(true);
    });

    it('should leave no timer pending', async () => {
      babylon.loadAssetContainer.mockResolvedValue(emoteContainer);

      await isEmote(model);

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // The browser keeps only a few WebGL contexts per page, so each detection must hand its own back.
  describe('when a detection ends', () => {
    it('should have asked for an engine that gives its WebGL context back on disposal', async () => {
      babylon.loadAssetContainer.mockResolvedValue(emoteContainer);

      await isEmote(model);

      expect(babylon.engine).toHaveBeenCalledWith(expect.anything(), false, {
        loseContextOnDispose: true,
      });
    });

    it('should dispose the engine of a model that loaded', async () => {
      babylon.loadAssetContainer.mockResolvedValue(emoteContainer);

      await isEmote(model);

      expect(babylon.disposeEngine).toHaveBeenCalledTimes(1);
    });

    it('should dispose the engine of a model that failed to load', async () => {
      babylon.loadAssetContainer.mockRejectedValue(new Error('corrupt glb'));

      await isEmote(model);

      expect(babylon.disposeEngine).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the model is a .gltf file named in capitals', () => {
    it('should load it as a .gltf', async () => {
      babylon.loadAssetContainer.mockResolvedValue(emoteContainer);

      await isEmote(new File([], 'MODEL.GLTF'));

      expect(babylon.loadAssetContainer.mock.calls[0][4]).toBe('.gltf');
    });
  });

  // Detections queue up for the whole page, so a closed dialog's must not hold back the next one's.
  describe('when the caller aborts while its models are being checked', () => {
    let checks: AbortController;

    beforeEach(() => {
      checks = new AbortController();
      babylon.loadAssetContainer.mockReturnValue(new Promise(() => {}));
    });

    it('should end the detection in hand at once, as not an emote', async () => {
      const detecting = isEmote(model, checks.signal);
      await vi.advanceTimersByTimeAsync(0);

      checks.abort();

      await expect(detecting).resolves.toBe(false);
      expect(babylon.disposeEngine).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(console.error).not.toHaveBeenCalled();
    });

    it('should answer for the queued models without loading them', async () => {
      const detecting = Promise.all(
        ['a.glb', 'b.glb', 'c.glb'].map(name => isEmote(new File([], name), checks.signal)),
      );
      await vi.advanceTimersByTimeAsync(0);

      checks.abort();

      await expect(detecting).resolves.toEqual([false, false, false]);
      expect(babylon.loadAssetContainer).toHaveBeenCalledTimes(1);
    });

    it('should let the next caller be answered right away', async () => {
      void isEmote(model, checks.signal);
      void isEmote(new File([], 'queued.glb'), checks.signal);
      await vi.advanceTimersByTimeAsync(0);
      checks.abort();
      babylon.loadAssetContainer.mockResolvedValue(emoteContainer);

      await expect(isEmote(new File([], 'next.glb'))).resolves.toBe(true);
    });
  });

  describe('when the loader rejects', () => {
    it('should not be an emote, rather than propagate', async () => {
      babylon.loadAssetContainer.mockRejectedValue(new Error('corrupt glb'));

      await expect(isEmote(model)).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('when no WebGL context can be created', () => {
    it('should not be an emote, rather than propagate', async () => {
      babylon.engineError = new Error('WebGL not supported');

      await expect(isEmote(model)).resolves.toBe(false);
    });
  });

  describe('when the file is not a model', () => {
    it('should not be an emote, without loading it', async () => {
      await expect(isEmote(new File([], 'texture.png'))).resolves.toBe(false);
      expect(babylon.loadAssetContainer).not.toHaveBeenCalled();
    });
  });

  // Each detection holds a WebGL context, and the browser drops the oldest one on the page when
  // too many are open: the one the asset explorer draws thumbnails with.
  describe('when several models are checked at once', () => {
    it('should load one at a time', async () => {
      const loads: Array<(container: unknown) => void> = [];
      babylon.loadAssetContainer.mockImplementation(
        () => new Promise(resolve => loads.push(resolve)),
      );

      const checks = Promise.all([isEmote(model), isEmote(new File([], 'other.glb'))]);
      await vi.advanceTimersByTimeAsync(0);
      expect(loads).toHaveLength(1);

      loads[0](emoteContainer);
      await vi.advanceTimersByTimeAsync(0);
      expect(loads).toHaveLength(2);

      loads[1]({ animationGroups: [], transformNodes: [] });
      await expect(checks).resolves.toEqual([true, false]);
    });
  });

  // The import dialog awaits one of these per selected file before it renders anything, so a load
  // that never settles leaves the modal permanently empty with nothing logged.
  describe('when the loader never settles', () => {
    it('should give up and report not an emote so the dialog can still open', async () => {
      babylon.loadAssetContainer.mockReturnValue(new Promise(() => {}));

      let settled = false;
      const detecting = isEmote(model).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(detecting).resolves.toBe(false);
      expect(console.error).toHaveBeenCalled();
    });
  });
});
