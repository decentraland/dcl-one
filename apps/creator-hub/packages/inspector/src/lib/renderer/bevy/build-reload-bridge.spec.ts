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

  const emit = (event: SceneBuildEvent) => listener?.(event);
  const cycle = (...files: string[]) => {
    for (const file of files) emit({ kind: 'rebuild', file });
    emit({ kind: 'bundle-saved' });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    listener = null;
    unsubscribe = vi.fn();
    reload = vi.fn();
    ownWrites = new Set();
    running = true;
    bridge = createBuildReloadBridge({
      subscribe: cb => {
        listener = cb;
        return unsubscribe;
      },
      isOwnWrite: file => ownWrites.has(file),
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
    it('should not reload', () => {
      cycle(COMPOSITE, ENTITY_NAMES);
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when a rebuild was triggered by a source file', () => {
    it('should reload once the bundle has landed and the cycles go quiet, naming the file', () => {
      cycle(CODE);

      expect(reload).not.toHaveBeenCalled();
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledWith(`source changed: ${CODE}`);
    });

    it('should reload even when an autosave shares the cycle', () => {
      cycle(COMPOSITE, CODE);
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should wait for the next bundle when a new cycle starts before the reload fires', () => {
      cycle(CODE);
      vi.advanceTimersByTime(QUIET_MS - 1);
      cycle(COMPOSITE);

      vi.advanceTimersByTime(QUIET_MS - 1);
      expect(reload).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a rebuild was queued behind the bundle that just landed', () => {
    // The bundler serialises overlapping rebuilds: the second cycle's trigger line is
    // printed while the first is still building, so the first bundle-saved takes it,
    // and the second bundle-saved arrives with no trigger of its own.
    it('should reload again for an edit whose bundle was the queued one', () => {
      emit({ kind: 'rebuild', file: COMPOSITE }); // cycle A: a Transform autosave
      bridge.noteEdit();
      emit({ kind: 'rebuild', file: COMPOSITE }); // cycle B: the edit's autosave, queued
      emit({ kind: 'bundle-saved' }); // A lands — does not embed B
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);

      emit({ kind: 'bundle-saved' }); // B lands, no trigger left for it
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(2);
    });

    it('should coalesce when the queued bundle lands inside the quiet window', () => {
      cycle(CODE);
      vi.advanceTimersByTime(QUIET_MS - 1);
      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should stay quiet when the previous bundle decided nothing', () => {
      cycle(COMPOSITE);
      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });

    it('should leave a deferred reload to Play, which loads the newest bundle anyway', () => {
      running = false;
      bridge.noteEdit();
      cycle(COMPOSITE);
      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
      expect(bridge.takeDeferredReload()).toBe(true);
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when a rebuild was triggered only by files under a tool folder', () => {
    it('should not reload', () => {
      cycle('.agents/skills/a/index.ts', '.claude/skills/a/index.ts');
      vi.advanceTimersByTime(QUIET_MS * 2);
      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when the inspector itself wrote the source file', () => {
    it('should treat the rebuild like an autosave and not reload', () => {
      ownWrites.add(UI_ROOT);
      cycle(UI_ROOT);
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when an edit that is not sent live', () => {
    it('should reload on the bundle that embeds it, although only autosave files triggered it', () => {
      bridge.noteEdit();
      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledWith('an edit that is not sent live');
    });

    it('should reload just once for the edit', () => {
      bridge.noteEdit();
      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS);
      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('when an edit that is not sent live while the scene is frozen', () => {
    beforeEach(() => {
      running = false;
      bridge.noteEdit();
      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS * 10);
    });

    it('should not reload, and hand the reload to Play exactly once', () => {
      expect(reload).not.toHaveBeenCalled();
      expect(bridge.takeDeferredReload()).toBe(true);
      expect(bridge.takeDeferredReload()).toBe(false);
    });

    it('should let a later code change reload immediately and cover the deferred one', () => {
      cycle(CODE);
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when an edit is made while an earlier rebuild is under way', () => {
    beforeEach(() => {
      emit({ kind: 'rebuild', file: COMPOSITE }); // a move, saved before the edit
      bridge.noteEdit();
    });

    it('should reload once, on the bundle with the edit', () => {
      emit({ kind: 'bundle-saved' });
      emit({ kind: 'rebuild', file: COMPOSITE });
      vi.advanceTimersByTime(QUIET_MS * 10);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should make a Play before the bundle with the edit wait for it', () => {
      running = false;
      emit({ kind: 'bundle-saved' });
      emit({ kind: 'rebuild', file: COMPOSITE });
      running = true;
      expect(bridge.awaitBuild()).toBe(true);
      vi.advanceTimersByTime(QUIET_MS * 10);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });
  });

  describe('when the bundler reports the save of an edit before the edit is noted', () => {
    beforeEach(() => {
      emit({ kind: 'rebuild', file: COMPOSITE });
      bridge.noteEdit();
    });

    it('should reload on its bundle, and not on that of a later move', () => {
      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);

      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a source file lands before the save of an edit', () => {
    it('should reload for each', () => {
      bridge.noteEdit();
      cycle(CODE);
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);

      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(2);
    });
  });

  describe('when Play is pressed after an edit', () => {
    beforeEach(() => {
      running = false;
    });

    const play = () => {
      running = true;
      return bridge.awaitBuild();
    };

    it('should wait for the bundle with the edit, then reload once', () => {
      bridge.noteEdit();
      expect(play()).toBe(true);
      emit({ kind: 'rebuild', file: COMPOSITE });
      vi.advanceTimersByTime(BUILD_WAIT_MS - 1);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS * 10);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
      expect(bridge.takeDeferredReload()).toBe(false);
    });

    it('should wait past the bundle of an earlier rebuild', () => {
      emit({ kind: 'rebuild', file: COMPOSITE });
      bridge.noteEdit();
      expect(play()).toBe(true);
      emit({ kind: 'bundle-saved' });
      emit({ kind: 'rebuild', file: COMPOSITE });
      vi.advanceTimersByTime(QUIET_MS * 2);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS * 10);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should wait for the second of two edits when only the first is in a bundle', () => {
      bridge.noteEdit();
      cycle(COMPOSITE);
      bridge.noteEdit();
      expect(play()).toBe(true);
      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.takeDeferredReload()).toBe(false);
    });

    it('should reload the last bundle when the build fails, and not wait again', () => {
      bridge.noteEdit();
      expect(play()).toBe(true);
      emit({ kind: 'rebuild', file: COMPOSITE });
      vi.advanceTimersByTime(BUILD_WAIT_MS + QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });

    it('should still reload on a bundle with the edit that lands after the wait', () => {
      bridge.noteEdit();
      play();
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);

      cycle(COMPOSITE);
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(2);
    });

    describe('and the bundle of an earlier save took the lines of both saves', () => {
      const BUILD_MS = 2500;

      beforeEach(() => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        vi.advanceTimersByTime(BUILD_MS - 50);
        bridge.noteEdit();
        emit({ kind: 'rebuild', file: COMPOSITE });
        vi.advanceTimersByTime(50);
        emit({ kind: 'bundle-saved' });
      });

      it('should wait for the bundle of the edit, then reload once', () => {
        expect(play()).toBe(true);
        vi.advanceTimersByTime(BUILD_MS);
        expect(reload).not.toHaveBeenCalled();

        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(BUILD_WAIT_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.awaitBuild()).toBe(false);
      });

      it('should wait no longer than another build takes when both saves were in one bundle', () => {
        expect(play()).toBe(true);
        vi.advanceTimersByTime(BUILD_MS + QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.awaitBuild()).toBe(false);
      });

      it('should not wait once the bundle of the edit is there', () => {
        emit({ kind: 'bundle-saved' });
        expect(play()).toBe(false);
        expect(bridge.takeDeferredReload()).toBe(true);
      });
    });

    it('should not wait long for an edit made after an item was dragged for a while', () => {
      cycle(COMPOSITE);
      for (let i = 0; i < 100; i++) {
        emit({ kind: 'rebuild', file: COMPOSITE });
        vi.advanceTimersByTime(90);
      }
      emit({ kind: 'bundle-saved' });
      bridge.noteEdit();
      cycle(COMPOSITE);
      expect(play()).toBe(true);
      vi.advanceTimersByTime(QUIET_MS * 2);

      expect(reload).toHaveBeenCalledTimes(1);
    });

    describe('and the bundle of an earlier save lands before the save of the edit is reported', () => {
      beforeEach(() => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        bridge.noteEdit();
        emit({ kind: 'bundle-saved' });
      });

      it('should wait for the bundle of the edit, then reload once', () => {
        expect(play()).toBe(true);
        emit({ kind: 'rebuild', file: COMPOSITE });
        vi.advanceTimersByTime(QUIET_MS * 3);
        expect(reload).not.toHaveBeenCalled();

        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it('should take the bundle for that of the edit when no other save is reported', () => {
        expect(play()).toBe(true);
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);

        cycle(COMPOSITE);
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
      });
    });

    describe('and its save is reported long after the bundle of an earlier save', () => {
      const SAVE_MS = 2000;

      beforeEach(() => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        vi.advanceTimersByTime(QUIET_MS);
        bridge.noteEdit();
        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS * 2);
        expect(play()).toBe(true);
      });

      it('should wait for the bundle of the edit, then reload once', () => {
        vi.advanceTimersByTime(QUIET_MS * 2);
        cycle(COMPOSITE);
        expect(reload).not.toHaveBeenCalled();
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.awaitBuild()).toBe(false);
      });

      it('should reload the last bundle when the save fails, and not wait again', () => {
        vi.advanceTimersByTime(SAVE_MS - QUIET_MS * 2 - 1);
        expect(reload).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.awaitBuild()).toBe(false);
      });
    });

    it('should wait past the bundle of a source file saved just before the scene', () => {
      bridge.noteEdit();
      emit({ kind: 'rebuild', file: CODE });
      emit({ kind: 'rebuild', file: COMPOSITE });
      vi.advanceTimersByTime(QUIET_MS * 2);
      expect(play()).toBe(true);
      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).not.toHaveBeenCalled();

      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('should not wait for a build when an edit is noted only after its bundle', () => {
      emit({ kind: 'rebuild', file: COMPOSITE });
      bridge.noteEdit();
      expect(play()).toBe(true);
      emit({ kind: 'bundle-saved' });
      bridge.noteEdit();
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });

    it('should keep waiting when Play is pressed again, until the reload', () => {
      bridge.noteEdit();
      expect(play()).toBe(true);
      emit({ kind: 'rebuild', file: COMPOSITE });
      expect(bridge.awaitBuild()).toBe(true);
      emit({ kind: 'bundle-saved' });
      expect(bridge.awaitBuild()).toBe(true);
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });

    it('should reload when a build that fails starts just before the reload', () => {
      bridge.noteEdit();
      play();
      cycle(COMPOSITE);
      emit({ kind: 'rebuild', file: CODE });
      vi.advanceTimersByTime(BUILD_WAIT_MS + QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.awaitBuild()).toBe(false);
    });

    it('should not wait once a bundle has the edit', () => {
      bridge.noteEdit();
      cycle(COMPOSITE);
      expect(play()).toBe(false);
      expect(bridge.takeDeferredReload()).toBe(true);
    });

    it('should not wait when only an item was moved', () => {
      emit({ kind: 'rebuild', file: COMPOSITE });
      expect(play()).toBe(false);
      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when a source file changes while the scene is frozen', () => {
    it('should still reload immediately', () => {
      running = false;
      cycle(CODE);
      vi.advanceTimersByTime(QUIET_MS);

      expect(reload).toHaveBeenCalledTimes(1);
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when nothing is pending', () => {
    it('should report no deferred reload', () => {
      expect(bridge.takeDeferredReload()).toBe(false);
    });
  });

  describe('when the initial build finishes with no trigger', () => {
    it('should not reload', () => {
      emit({ kind: 'bundle-saved' });
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe('when a reload is requested', () => {
    describe('and no rebuild is under way', () => {
      it('should reload once the quiet window passes, even while frozen', () => {
        running = false;
        bridge.requestReload('restored');
        vi.advanceTimersByTime(QUIET_MS);

        expect(reload).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith('restored');
      });

      it('should reload on the bundle of a rebuild that starts within the quiet window', () => {
        bridge.requestReload('restored');
        emit({ kind: 'rebuild', file: COMPOSITE });
        vi.advanceTimersByTime(QUIET_MS * 10);
        expect(reload).not.toHaveBeenCalled();

        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
      });
    });

    describe('and a rebuild is under way', () => {
      it("should wait for that rebuild's bundle and reload once", () => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        bridge.requestReload('restored');
        bridge.requestReload('restored again');
        vi.advanceTimersByTime(QUIET_MS * 10);
        expect(reload).not.toHaveBeenCalled();

        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith('restored');
      });
    });

    describe('and a reload is already scheduled', () => {
      it('should reload once', () => {
        cycle(CODE);
        bridge.requestReload('restored');
        vi.advanceTimersByTime(QUIET_MS * 10);

        expect(reload).toHaveBeenCalledTimes(1);
      });
    });

    describe('and the rebuild under way fails', () => {
      // sdk-commands prints no "Bundle saved" line for a failed build.
      it('should stop waiting and reload the last bundle built', () => {
        emit({ kind: 'rebuild', file: COMPOSITE });
        bridge.requestReload('restored');
        vi.advanceTimersByTime(BUILD_WAIT_MS - 1);
        expect(reload).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1 + QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith('restored');
      });
    });

    describe('and a bundle queued behind the reload lands with no trigger of its own', () => {
      it('should not reload again', () => {
        cycle(COMPOSITE);
        bridge.requestReload('restored');
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);

        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS * 10);
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it('should not reload again after waiting for a rebuild that started in the quiet window', () => {
        bridge.requestReload('restored');
        cycle(COMPOSITE);
        vi.advanceTimersByTime(QUIET_MS);
        expect(reload).toHaveBeenCalledTimes(1);

        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS * 10);
        expect(reload).toHaveBeenCalledTimes(1);
      });
    });

    describe('and the rebuild under way holds an edit while frozen', () => {
      it('should reload on its bundle instead of waiting for Play', () => {
        running = false;
        bridge.noteEdit();
        emit({ kind: 'rebuild', file: COMPOSITE });
        bridge.requestReload('restored');
        emit({ kind: 'bundle-saved' });
        vi.advanceTimersByTime(QUIET_MS);

        expect(reload).toHaveBeenCalledTimes(1);
        expect(bridge.takeDeferredReload()).toBe(false);
      });
    });
  });

  describe('when disconnected', () => {
    it('should unsubscribe and cancel a pending reload', () => {
      cycle(CODE);
      bridge.disconnect();
      vi.advanceTimersByTime(QUIET_MS * 10);

      expect(unsubscribe).toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    });
  });
});
