import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SceneBuildEvent } from '../../logic/scene-build-events';
import {
  createBuildReloadBridge,
  isEditorOutput,
  isOutsideSceneCode,
  type BuildReloadBridge,
} from './build-reload-bridge';

const COMPOSITE = 'assets/scene/main.composite';
const ENTITY_NAMES = 'assets/scene/entity-names.ts';
const CODE = 'src/index.ts';
const UI_ROOT = 'src/ui/root.tsx';
const QUIET_MS = 300;
const BUILD_WAIT_MS = 5000;

describe('isEditorOutput', () => {
  it('should recognise the autosave outputs in any slash style', () => {
    expect(isEditorOutput(COMPOSITE)).toBe(true);
    expect(isEditorOutput('assets\\scene\\entity-names.ts')).toBe(true);
    expect(isEditorOutput('./assets/scene/main.composite')).toBe(true);
  });

  it('should not claim source files or nested look-alikes', () => {
    expect(isEditorOutput(CODE)).toBe(false);
    expect(isEditorOutput('vendor/assets/scene/main.composite')).toBe(false);
  });
});

describe('isOutsideSceneCode', () => {
  it('should recognise files under a tool folder in any slash style', () => {
    expect(isOutsideSceneCode('.agents/skills/promote-scene/scripts/video/src/Root.tsx')).toBe(
      true,
    );
    expect(isOutsideSceneCode('.claude\\skills\\a\\index.ts')).toBe(true);
    expect(isOutsideSceneCode('./.git/HEAD')).toBe(true);
    expect(isOutsideSceneCode('.editor/thumbnail.png')).toBe(true);
  });

  it('should not claim scene code, including code under other dot-folders', () => {
    expect(isOutsideSceneCode(CODE)).toBe(false);
    expect(isOutsideSceneCode(UI_ROOT)).toBe(false);
    expect(isOutsideSceneCode('./src/.generated/types.ts')).toBe(false);
  });

  it('should not judge an absolute path, which may pass through a hidden folder above the scene', () => {
    expect(isOutsideSceneCode('/Users/someone/.decentraland/scene/src/index.ts')).toBe(false);
    expect(isOutsideSceneCode('C:\\Users\\someone\\.scenes\\scene\\src\\index.ts')).toBe(false);
  });
});

describe('createBuildReloadBridge', () => {
  let listener: ((event: SceneBuildEvent) => void) | null;
  let unsubscribe: ReturnType<typeof vi.fn>;
  let reload: ReturnType<typeof vi.fn>;
  let ownWrites: Set<string>;
  let running: boolean;
  let bridge: BuildReloadBridge;
  /** How many edits the scene has that the built one lacks. */
  let pending: number;
  /** Whether the built scene has them. */
  let isBuilt: (isSceneSave: boolean) => Promise<boolean>;

  const noteEdit = () => bridge.noteEdit(1 as Entity, {} as ComponentDefinition<unknown>);
  const emit = (event: SceneBuildEvent) => listener?.(event);
  const cycle = (...files: string[]) => {
    for (const file of files) emit({ kind: 'rebuild', file });
    emit({ kind: 'bundle-saved' });
  };
  /** The bundle of an earlier save: it lacks the edit. */
  const landWithoutEdit = async () => {
    isBuilt = async () => false;
    emit({ kind: 'bundle-saved' });
    await vi.advanceTimersByTimeAsync(0);
    isBuilt = async () => true;
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    listener = null;
    unsubscribe = vi.fn();
    reload = vi.fn();
    ownWrites = new Set();
    running = true;
    pending = 0;
    isBuilt = async () => true;
    bridge = createBuildReloadBridge({
      subscribe: cb => {
        listener = cb;
        return unsubscribe;
      },
      isOwnWrite: file => ownWrites.has(file),
      edits: {
        add: () => pending++,
        get size() {
          return pending;
        },
        takeBuilt: async isSceneSave => {
          if (!(await isBuilt(isSceneSave))) return false;
          pending = 0;
          return true;
        },
      },
      reload,
      isRunning: () => running,
      quietMs: QUIET_MS,
    });
  });

  afterEach(() => {
    bridge.disconnect();
    vi.useRealTimers();
  });

  describe('when a rebuild was triggered only by the editor’s own autosave', () => {
    it('should not reload', async () => {
      cycle(COMPOSITE, ENTITY_NAMES);
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when a rebuild was triggered by a source file', () => {
    it('should reload once the bundle has landed and the cycles go quiet, naming the file', async () => {
      cycle(CODE);

      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledWith(`source changed: ${CODE}`);
    });

    it('should reload even when an autosave shares the cycle', async () => {
      cycle(COMPOSITE, CODE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should wait for the next bundle when a new cycle starts before the reload fires', async () => {
      cycle(CODE);
      await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
      cycle(COMPOSITE);

      await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a rebuild was queued behind the bundle that just landed', () => {
    // The bundler serialises overlapping rebuilds: the second cycle's trigger line is
    // printed while the first is still building, so the first bundle-saved takes it,
    // and the second bundle-saved arrives with no trigger of its own.
    it('should reload for an edit once, on the queued bundle that has it', async () => {
      emit({ kind: 'rebuild', file: COMPOSITE }); // cycle A: a Transform autosave
      noteEdit();
      emit({ kind: 'rebuild', file: COMPOSITE }); // cycle B: the edit's autosave, queued
      await landWithoutEdit();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' }); // B lands, no trigger left for it
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should coalesce when the queued bundle lands inside the quiet window', async () => {
      cycle(CODE);
      await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should stay quiet when the previous bundle decided nothing', async () => {
      cycle(COMPOSITE);
      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });

    it('should leave a deferred reload to Play, which loads the newest bundle anyway', async () => {
      running = false;
      noteEdit();
      cycle(COMPOSITE);
      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
      expect(bridge.takeDeferredReload()).toBe(true);
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when a rebuild was triggered only by files under a tool folder', () => {
    it('should not reload', async () => {
      cycle('.agents/skills/a/index.ts', '.claude/skills/a/index.ts');
      await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when the inspector itself wrote the source file', () => {
    it('should treat the rebuild like an autosave and not reload', async () => {
      ownWrites.add(UI_ROOT);
      cycle(UI_ROOT);
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when an edit that is not sent live', () => {
    it('should reload on the bundle that embeds it, although only autosave files triggered it', async () => {
      noteEdit();
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledWith('an edit that is not sent live');
    });

    it('should reload just once for the edit', async () => {
      noteEdit();
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('when an edit that is not sent live while the scene is frozen', () => {
    beforeEach(async () => {
      running = false;
      noteEdit();
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
    });

    it('should not reload, and hand the reload to Play exactly once', async () => {
      expect(reload).not.toHaveBeenCalled();
      expect(bridge.takeDeferredReload()).toBe(true);
      expect(bridge.takeDeferredReload()).toBe(false);
    });

    it('should let a later code change reload immediately and cover the deferred one', async () => {
      cycle(CODE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when a bundle without the edit lands first', () => {
    beforeEach(async () => {
      emit({ kind: 'rebuild', file: COMPOSITE }); // a move, saved before the edit
      noteEdit();
      await landWithoutEdit();
    });

    it('should not reload until a bundle has the edit, however late its save is', async () => {
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS * 10);
      expect(reload).not.toHaveBeenCalled();

      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledWith('an edit that is not sent live');

      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should reload at once for a source file, and again for the edit', async () => {
      emit({ kind: 'rebuild', file: CODE });
      await landWithoutEdit();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);

      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(2);
    });
  });

  describe('when the built scene is asked for an edit', () => {
    it.each([
      ['a save of the scene', [CODE, COMPOSITE], true],
      ['a source file', [CODE], false],
      ['a build queued behind the last bundle', [], false],
    ])('should tell that %s started the build', async (_when, files, isSceneSave) => {
      isBuilt = vi.fn(async () => true);
      noteEdit();
      cycle(...files);
      expect(isBuilt).toHaveBeenCalledWith(isSceneSave);
    });
  });

  describe('when a new cycle starts while the built scene is read', () => {
    it('should reload on the bundle of that cycle', async () => {
      let answer = (_hasEdit: boolean) => {};
      noteEdit();
      isBuilt = () => new Promise(resolve => (answer = resolve));
      cycle(COMPOSITE);
      emit({ kind: 'rebuild', file: COMPOSITE });
      answer(true);
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('when disconnected while the built scene is read', () => {
    it('should not reload', async () => {
      noteEdit();
      cycle(COMPOSITE);
      bridge.disconnect();
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when Play is pressed after an edit', () => {
    beforeEach(() => {
      running = false;
      noteEdit();
    });

    const play = () => {
      running = true;
      return bridge.awaitBuild();
    };

    it('should wait for the bundle with the edit, then reload once', async () => {
      expect(play()).toBe(true);
      emit({ kind: 'rebuild', file: COMPOSITE });
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS - 1);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
      expect(bridge.takeDeferredReload()).toBe(false);
    });

    it('should not wait once a bundle has the edit', async () => {
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(0);
      expect(play()).toBe(false);
      expect(bridge.takeDeferredReload()).toBe(true);
    });

    it('should wait for a second edit when only the first is in a bundle', async () => {
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(0);
      noteEdit();
      expect(play()).toBe(true);
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.takeDeferredReload()).toBe(false);
    });

    it('should wait while the built scene is read', async () => {
      let answer = (_hasEdit: boolean) => {};
      isBuilt = () => new Promise(resolve => (answer = resolve));
      cycle(COMPOSITE);
      expect(play()).toBe(true);
      await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
      expect(reload).not.toHaveBeenCalled();

      answer(true);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should reload the last bundle when the built scene can not be read in time', async () => {
      isBuilt = () => new Promise(() => {});
      cycle(COMPOSITE);
      expect(play()).toBe(true);
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS + QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });

    it('should reload the last bundle when the build fails, and not wait again', async () => {
      expect(play()).toBe(true);
      emit({ kind: 'rebuild', file: COMPOSITE });
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS + QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });

    it('should still reload on a bundle with the edit that lands after the wait', async () => {
      play();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);

      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(2);
    });

    describe.each([
      ['before', () => play()],
      ['after', () => {}],
    ])('and a bundle without the edit lands %s it', (_when, playBefore) => {
      beforeEach(async () => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        playBefore();
        await landWithoutEdit();
        expect(play()).toBe(true);
      });

      it('should wait for a save reported late, then reload once', async () => {
        await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS / 2);
        emit({ kind: 'rebuild', file: COMPOSITE });
        await vi.advanceTimersByTimeAsync(QUIET_MS);
        expect(reload).not.toHaveBeenCalled();

        emit({ kind: 'bundle-saved' });
        await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS * 2);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.awaitBuild()).toBe(false);
      });

      it('should wait past any other bundle without the edit', async () => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        await landWithoutEdit();
        await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
        expect(reload).not.toHaveBeenCalled();
      });

      it('should reload the last bundle when the save fails, and not wait again', async () => {
        await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS - 1);
        expect(reload).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1 + QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.awaitBuild()).toBe(false);
      });
    });

    it('should not wait long when no save is reported, as with autosave off', async () => {
      emit({ kind: 'rebuild', file: CODE });
      await landWithoutEdit();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      reload.mockClear();
      expect(play()).toBe(true);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should wait for the edit although a source file is about to reload the scene', async () => {
      emit({ kind: 'rebuild', file: COMPOSITE });
      emit({ kind: 'rebuild', file: CODE });
      await landWithoutEdit();
      expect(play()).toBe(true);
      await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should keep waiting when Play is pressed again, until the reload', async () => {
      expect(play()).toBe(true);
      emit({ kind: 'rebuild', file: COMPOSITE });
      expect(bridge.awaitBuild()).toBe(true);
      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.awaitBuild()).toBe(true);
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });

    it('should reload when a build that fails starts just before the reload', async () => {
      play();
      cycle(COMPOSITE);
      await vi.advanceTimersByTimeAsync(0);
      emit({ kind: 'rebuild', file: CODE });
      await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS + QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });
  });

  describe('when Play is pressed after an item was only moved', () => {
    it('should not wait', async () => {
      emit({ kind: 'rebuild', file: COMPOSITE });
      expect(bridge.awaitBuild()).toBe(false);
      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when a source file changes while the scene is frozen', () => {
    it('should still reload immediately', async () => {
      running = false;
      cycle(CODE);
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when nothing is pending', () => {
    it('should report no deferred reload', async () => {
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when the initial build finishes with no trigger', () => {
    it('should not reload', async () => {
      emit({ kind: 'bundle-saved' });
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when a reload is requested', () => {
    describe('and no rebuild is under way', () => {
      it('should reload once the quiet window passes, even while frozen', async () => {
        running = false;
        bridge.requestReload('restored');
        await vi.advanceTimersByTimeAsync(QUIET_MS);

        expect(reload).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith('restored');
      });

      it('should reload on the bundle of a rebuild that starts within the quiet window', async () => {
        bridge.requestReload('restored');
        emit({ kind: 'rebuild', file: COMPOSITE });
        await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
        expect(reload).not.toHaveBeenCalled();

        emit({ kind: 'bundle-saved' });
        await vi.advanceTimersByTimeAsync(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
      });
    });

    describe('and a rebuild is under way', () => {
      it("should wait for that rebuild's bundle and reload once", async () => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        bridge.requestReload('restored');
        bridge.requestReload('restored again');
        await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
        expect(reload).not.toHaveBeenCalled();

        emit({ kind: 'bundle-saved' });
        await vi.advanceTimersByTimeAsync(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith('restored');
      });
    });

    describe('and a reload is already scheduled', () => {
      it('should reload once', async () => {
        cycle(CODE);
        bridge.requestReload('restored');
        await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

        expect(reload).toHaveBeenCalledTimes(1);
      });
    });

    describe('and the rebuild under way fails', () => {
      // sdk-commands prints no "Bundle saved" line for a failed build.
      it('should stop waiting and reload the last bundle built', async () => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        bridge.requestReload('restored');
        await vi.advanceTimersByTimeAsync(BUILD_WAIT_MS - 1);
        expect(reload).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1 + QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith('restored');
      });
    });

    describe('and a bundle queued behind the reload lands with no trigger of its own', () => {
      it('should not reload again', async () => {
        cycle(COMPOSITE);
        bridge.requestReload('restored');
        await vi.advanceTimersByTimeAsync(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);

        emit({ kind: 'bundle-saved' });
        await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it('should not reload again after waiting for a rebuild that started in the quiet window', async () => {
        bridge.requestReload('restored');
        cycle(COMPOSITE);
        await vi.advanceTimersByTimeAsync(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);

        emit({ kind: 'bundle-saved' });
        await vi.advanceTimersByTimeAsync(QUIET_MS * 10);
        expect(reload).toHaveBeenCalledTimes(1);
      });
    });

    describe('and the rebuild under way holds an edit while frozen', () => {
      it('should reload on its bundle instead of waiting for Play', async () => {
        running = false;
        noteEdit();
        emit({ kind: 'rebuild', file: COMPOSITE });
        bridge.requestReload('restored');
        emit({ kind: 'bundle-saved' });
        await vi.advanceTimersByTimeAsync(QUIET_MS);

        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.takeDeferredReload()).toBe(false);
      });
    });
  });

  describe('when disconnected', () => {
    it('should unsubscribe and cancel a pending reload', async () => {
      cycle(CODE);
      bridge.disconnect();
      await vi.advanceTimersByTimeAsync(QUIET_MS * 10);

      expect(unsubscribe).toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    });
  });
});
