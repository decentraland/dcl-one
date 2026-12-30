import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SceneBuildEvent } from '../../logic/scene-build-events';
import { BevyRenderer } from './BevyRenderer';
import type { BuildReloadBridge } from './build-reload-bridge';
import { connectSceneReload } from './scene-reload';

const COMPOSITE = 'assets/scene/main.composite';
const QUIET_MS = 300;
const BUILD_WAIT_MS = 5000;

/** The renderer, the run poster and the reload bridge as `register` joins them, without an engine. */
describe('connectSceneReload', () => {
  let renderer: BevyRenderer;
  let bridge: BuildReloadBridge;
  let emit: (event: SceneBuildEvent) => void;
  /** What the engine is told to do, in order. */
  let engine: string[];
  let focus: ReturnType<typeof vi.fn>;

  const save = () => emit({ kind: 'rebuild', file: COMPOSITE });
  const land = () => emit({ kind: 'bundle-saved' });
  const run = () => renderer.sceneRun.setRunning(true);
  const pause = () => renderer.sceneRun.setRunning(false);
  const stop = () => void renderer.sceneRun.reset();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    engine = [];
    focus = vi.fn();
    renderer = new BevyRenderer();
    bridge = connectSceneReload(renderer, {
      iframe: { focus },
      subscribe: listener => {
        emit = listener;
        return () => {};
      },
      isOwnWrite: () => false,
      isStopped: () => true,
      takeStage: () => false,
      postRunning: running => engine.push(running ? 'run' : 'freeze'),
      setSceneFrozen: () => {},
    });
    renderer.setSceneResetter(async () => {
      bridge.takeDeferredReload();
      engine.push('reload');
    });
  });

  afterEach(() => {
    bridge.disconnect();
    renderer.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('when the scene is run before a bundle has the last edit', () => {
    beforeEach(() => {
      bridge.noteEdit();
      save();
      run();
    });

    it('should run the scene only once it is reloaded from that bundle', () => {
      expect(renderer.sceneRun.isRunning()).toBe(true);
      expect(engine).toEqual([]);

      land();
      vi.advanceTimersByTime(QUIET_MS);
      expect(engine).toEqual(['reload']);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);
    });

    it('should not run the outdated scene when it is paused and run again', () => {
      pause();
      run();
      land();
      vi.advanceTimersByTime(QUIET_MS);
      renderer.notifyResetComplete();

      expect(engine).toEqual(['freeze', 'reload', 'run']);
    });

    it('should leave the scene stopped when it is stopped', () => {
      stop();
      renderer.notifyResetComplete();
      land();
      vi.advanceTimersByTime(BUILD_WAIT_MS);
      renderer.notifyResetComplete();

      expect(engine).not.toContain('run');
      expect(renderer.sceneRun.isRunning()).toBe(false);
    });

    it('should run the scene when it is stopped and run again before the stop is done', () => {
      stop();
      run();
      land();
      vi.advanceTimersByTime(QUIET_MS);
      renderer.notifyResetComplete();

      expect(engine).toEqual(['reload', 'reload', 'run']);
      expect(renderer.sceneRun.isRunning()).toBe(true);
    });

    it('should run the last scene built when the build fails', () => {
      vi.advanceTimersByTime(BUILD_WAIT_MS + QUIET_MS);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);

      pause();
      run();
      expect(engine).toEqual(['reload', 'run', 'freeze', 'run']);
    });
  });

  describe('when the bundle of an earlier save lands just before the scene is run', () => {
    it('should run the scene once, from the bundle with the edit', () => {
      save();
      vi.advanceTimersByTime(QUIET_MS);
      bridge.noteEdit();
      save();
      land();
      run();
      vi.advanceTimersByTime(QUIET_MS);
      expect(engine).toEqual([]);

      land();
      vi.advanceTimersByTime(QUIET_MS);
      renderer.notifyResetComplete();
      vi.advanceTimersByTime(BUILD_WAIT_MS);
      expect(engine).toEqual(['reload', 'run']);
    });
  });

  describe('when the scene is run once a bundle has the edit', () => {
    it('should reload the scene at once, then run it', () => {
      bridge.noteEdit();
      save();
      land();
      run();
      expect(engine).toEqual(['reload']);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);
      expect(focus).toHaveBeenCalledTimes(1);
    });
  });

  describe('when an edit is made while the scene runs', () => {
    beforeEach(() => {
      run();
      expect(focus).toHaveBeenCalledTimes(1);
      bridge.noteEdit();
      save();
      land();
      vi.advanceTimersByTime(QUIET_MS);
      expect(engine).toEqual(['run', 'reload']);
    });

    it('should run the scene again and leave the keyboard focus where it is', () => {
      renderer.notifyResetComplete();
      expect(engine).toEqual(['run', 'reload', 'run']);
      expect(focus).toHaveBeenCalledTimes(1);
    });

    it('should move the keyboard focus into the scene for a Run pressed before it is loaded', () => {
      pause();
      run();
      expect(focus).toHaveBeenCalledTimes(2);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['run', 'reload', 'run']);
    });
  });

  describe('when the save of an edit is reported long after the bundle of an earlier save', () => {
    beforeEach(() => {
      run();
      save();
      vi.advanceTimersByTime(QUIET_MS);
      bridge.noteEdit();
      land();
      vi.advanceTimersByTime(QUIET_MS);
      renderer.notifyResetComplete();
    });

    it('should reload the running scene again, on the bundle with the edit', () => {
      expect(engine).toEqual(['run', 'reload', 'run']);
      vi.advanceTimersByTime(QUIET_MS * 2);
      save();
      land();
      vi.advanceTimersByTime(QUIET_MS);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['run', 'reload', 'run', 'reload', 'run']);
    });

    it('should leave the running scene as it is when the save fails', () => {
      vi.advanceTimersByTime(BUILD_WAIT_MS * 2);
      expect(engine).toEqual(['run', 'reload', 'run']);
    });
  });

  describe('when the scene is run after an item was moved', () => {
    it('should run it as it is', () => {
      save();
      run();
      land();
      vi.advanceTimersByTime(BUILD_WAIT_MS);
      expect(engine).toEqual(['run']);
    });
  });
});
