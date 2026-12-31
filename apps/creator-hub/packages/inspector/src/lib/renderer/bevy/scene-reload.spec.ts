import { Engine, Schemas } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SceneBuildEvent } from '../../logic/scene-build-events';
import { BevyRenderer } from './BevyRenderer';
import { dumpEngineToCrdtCommands } from '../../data-layer/host/utils/engine-to-composite';
import type { BuildReloadBridge } from './build-reload-bridge';
import { createPendingEdits } from './pending-edits';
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

  let edit: () => void;
  let save: () => void;
  let land: () => Promise<void>;
  const run = () => renderer.sceneRun.setRunning(true);
  const pause = () => renderer.sceneRun.setRunning(false);
  const stop = () => void renderer.sceneRun.reset();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    engine = [];
    focus = vi.fn();
    renderer = new BevyRenderer();
    const scene = Engine();
    const Score = scene.defineComponent('score', { value: Schemas.Int });
    const box = scene.addEntity();
    let built = dumpEngineToCrdtCommands(scene);
    const saves: Uint8Array[] = [];
    edit = () => {
      Score.createOrReplace(box, { value: (Score.getOrNull(box)?.value ?? 0) + 1 });
      bridge.noteEdit(box, Score);
    };
    save = () => {
      saves.push(dumpEngineToCrdtCommands(scene));
      emit({ kind: 'rebuild', file: COMPOSITE });
    };
    land = async () => {
      built = saves.shift() ?? built;
      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(0);
    };
    bridge = connectSceneReload(renderer, {
      iframe: { focus },
      subscribe: listener => {
        emit = listener;
        return () => {};
      },
      isOwnWrite: () => false,
      edits: createPendingEdits(async () => built),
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
    beforeEach(async () => {
      edit();
      save();
      run();
    });

    it('should run the scene only once it is reloaded from that bundle', async () => {
      expect(renderer.sceneRun.isRunning()).toBe(true);
      expect(engine).toEqual([]);

      await land();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(engine).toEqual(['reload']);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);
    });

    it('should not run the outdated scene when it is paused and run again', async () => {
      pause();
      run();
      await land();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      renderer.notifyResetComplete();

      expect(engine).toEqual(['freeze', 'reload', 'run']);
    });

    it('should leave the scene stopped when it is stopped', async () => {
      stop();
      renderer.notifyResetComplete();
      await land();
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS);
      renderer.notifyResetComplete();

      expect(engine).not.toContain('run');
      expect(renderer.sceneRun.isRunning()).toBe(false);
    });

    it('should run the scene when it is stopped and run again before the stop is done', async () => {
      stop();
      run();
      await land();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      renderer.notifyResetComplete();

      expect(engine).toEqual(['reload', 'reload', 'run']);
      expect(renderer.sceneRun.isRunning()).toBe(true);
    });

    it('should run the last scene built when the build fails', async () => {
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS + QUIET_MS);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);

      pause();
      run();
      expect(engine).toEqual(['reload', 'run', 'freeze', 'run']);
    });
  });

  describe('when the bundle of an earlier save lands just before the scene is run', () => {
    it('should run the scene once, from the bundle with the edit', async () => {
      save();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      edit();
      save();
      await land();
      run();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(engine).toEqual([]);

      await land();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      renderer.notifyResetComplete();
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS);
      expect(engine).toEqual(['reload', 'run']);
    });
  });

  describe('when the scene is run once a bundle has the edit', () => {
    it('should reload the scene at once, then run it', async () => {
      edit();
      save();
      await land();
      run();
      expect(engine).toEqual(['reload']);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);
      expect(focus).toHaveBeenCalledTimes(1);
    });
  });

  describe('when an edit is made while the scene runs', () => {
    beforeEach(async () => {
      run();
      expect(focus).toHaveBeenCalledTimes(1);
      edit();
      save();
      await land();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(engine).toEqual(['run', 'reload']);
    });

    it('should run the scene again and leave the keyboard focus where it is', async () => {
      renderer.notifyResetComplete();
      expect(engine).toEqual(['run', 'reload', 'run']);
      expect(focus).toHaveBeenCalledTimes(1);
    });

    it('should move the keyboard focus into the scene for a Run pressed before it is loaded', async () => {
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
    });

    describe.each([
      ['right after the earlier save', 1],
      ['later', QUIET_MS],
    ])('and the edit is made %s', (_when, delayMs) => {
      beforeEach(async () => {
        await vi.advanceTimersByTimeAsync(delayMs);
        edit();
        await land();
        await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS * 2);
      });

      it('should reload the running scene only once, on the bundle with the edit', async () => {
        expect(engine).toEqual(['run']);
        save();
        await land();
        await vi.advanceTimersByTimeAsync(QUIET_MS);
        renderer.notifyResetComplete();
        expect(engine).toEqual(['run', 'reload', 'run']);
      });
    });
  });

  describe('when the scene is run and the save of the last edit is reported late', () => {
    beforeEach(async () => {
      save();
      edit();
      await land();
      run();
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS / 2);
    });

    it('should run the scene once, with the edit', async () => {
      expect(engine).toEqual([]);
      save();
      await land();
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS * 2);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);
    });

    it('should run the last scene built when the save fails', async () => {
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS / 2 + QUIET_MS);
      renderer.notifyResetComplete();
      expect(engine).toEqual(['reload', 'run']);
    });
  });

  describe('when the scene is run after an item was moved', () => {
    it('should run it as it is', async () => {
      save();
      run();
      await land();
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS);
      expect(engine).toEqual(['run']);
    });
  });
});
