import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createSceneRunPoster } from './scene-run-poster';

describe('createSceneRunPoster', () => {
  let options: {
    awaitBuild: ReturnType<typeof vi.fn>;
    takeDeferredReload: ReturnType<typeof vi.fn>;
    takeStage: ReturnType<typeof vi.fn>;
    reloadAndRun: ReturnType<typeof vi.fn>;
    postRunning: ReturnType<typeof vi.fn>;
    setSceneFrozen: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    options = {
      awaitBuild: vi.fn(() => false),
      takeDeferredReload: vi.fn(() => false),
      takeStage: vi.fn(() => false),
      reloadAndRun: vi.fn(),
      postRunning: vi.fn(),
      setSceneFrozen: vi.fn(),
    };
  });

  describe('when the scene is run', () => {
    beforeEach(() => {
      createSceneRunPoster(options)(true);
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

    it('should reload the scene and run it once reloaded', () => {
      expect(options.reloadAndRun).toHaveBeenCalled();
      expect(options.postRunning).not.toHaveBeenCalled();
    });
  });

  describe('when the scene is run before a bundle has the last edit', () => {
    beforeEach(() => {
      options.awaitBuild.mockReturnValue(true);
      createSceneRunPoster(options)(true);
    });

    it('should leave the outdated scene frozen until the reload', () => {
      expect(options.postRunning).not.toHaveBeenCalled();
      expect(options.setSceneFrozen).not.toHaveBeenCalled();
      expect(options.reloadAndRun).not.toHaveBeenCalled();
    });
  });

  describe('when the scene is run after a level was shown in it', () => {
    beforeEach(() => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      options.takeStage.mockReturnValue(true);
      createSceneRunPoster(options)(true);
    });

    it('should run the scene once it is loaded without the level', () => {
      expect(options.reloadAndRun).toHaveBeenCalled();
      expect(options.postRunning).not.toHaveBeenCalled();
    });
  });

  describe('when the scene is paused with a level in it', () => {
    it('should leave the scene as it is', () => {
      options.takeStage.mockReturnValue(true);
      createSceneRunPoster(options)(false);
      expect(options.reloadAndRun).not.toHaveBeenCalled();
      expect(options.postRunning).toHaveBeenCalledWith(false);
    });
  });
});
