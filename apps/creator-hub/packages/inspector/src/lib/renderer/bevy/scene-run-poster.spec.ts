import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createSceneRunPoster } from './scene-run-poster';

describe('createSceneRunPoster', () => {
  let options: {
    iframe: { focus: ReturnType<typeof vi.fn> };
    awaitBuild: ReturnType<typeof vi.fn>;
    takeDeferredReload: ReturnType<typeof vi.fn>;
    takeStage: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
    requestRunning: ReturnType<typeof vi.fn>;
    postRunning: ReturnType<typeof vi.fn>;
    setSceneFrozen: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    options = {
      iframe: { focus: vi.fn() },
      awaitBuild: vi.fn(() => false),
      takeDeferredReload: vi.fn(() => false),
      takeStage: vi.fn(() => false),
      reset: vi.fn(),
      requestRunning: vi.fn(),
      postRunning: vi.fn(),
      setSceneFrozen: vi.fn(),
    };
  });

  describe('when the scene is run', () => {
    beforeEach(() => {
      createSceneRunPoster(options)(true);
    });

    it('should move the keyboard focus into the engine frame', () => {
      expect(options.iframe.focus).toHaveBeenCalled();
    });

    it('should run the scene in the engine', () => {
      expect(options.postRunning).toHaveBeenCalledWith(true);
      expect(options.setSceneFrozen).toHaveBeenCalledWith(false);
    });
  });

  describe('when the scene is paused', () => {
    beforeEach(() => {
      createSceneRunPoster(options)(false);
    });

    it('should leave the keyboard focus where it is', () => {
      expect(options.iframe.focus).not.toHaveBeenCalled();
    });

    it('should freeze the scene in the engine', () => {
      expect(options.postRunning).toHaveBeenCalledWith(false);
      expect(options.setSceneFrozen).toHaveBeenCalledWith(true);
    });
  });

  describe('when the scene is run after an edit made while it was frozen', () => {
    beforeEach(() => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      options.takeDeferredReload.mockReturnValue(true);
      createSceneRunPoster(options)(true);
    });

    it('should move the keyboard focus into the engine frame', () => {
      expect(options.iframe.focus).toHaveBeenCalled();
    });

    it('should reload the scene and run it once reloaded', () => {
      expect(options.reset).toHaveBeenCalled();
      expect(options.requestRunning).toHaveBeenCalledWith(true);
      expect(options.postRunning).not.toHaveBeenCalled();
    });
  });

  describe('when the scene is run before a bundle has the last edit', () => {
    beforeEach(() => {
      options.awaitBuild.mockReturnValue(true);
      createSceneRunPoster(options)(true);
    });

    it('should leave the outdated scene frozen until the reload', () => {
      expect(options.iframe.focus).toHaveBeenCalled();
      expect(options.postRunning).not.toHaveBeenCalled();
      expect(options.setSceneFrozen).not.toHaveBeenCalled();
      expect(options.reset).not.toHaveBeenCalled();
    });
  });

  describe('when the scene is run after a level was shown in it', () => {
    beforeEach(() => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      options.takeStage.mockReturnValue(true);
      createSceneRunPoster(options)(true);
    });

    it('should run the scene once it is loaded without the level', () => {
      expect(options.reset).toHaveBeenCalled();
      expect(options.requestRunning).toHaveBeenCalledWith(true);
      expect(options.postRunning).not.toHaveBeenCalled();
    });
  });

  describe('when the scene is paused with a level in it', () => {
    it('should leave the scene as it is', () => {
      options.takeStage.mockReturnValue(true);
      createSceneRunPoster(options)(false);
      expect(options.reset).not.toHaveBeenCalled();
      expect(options.postRunning).toHaveBeenCalledWith(false);
    });
  });
});
