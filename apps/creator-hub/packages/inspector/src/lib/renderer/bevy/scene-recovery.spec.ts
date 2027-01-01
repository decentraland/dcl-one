import { createSceneRecovery } from './scene-recovery';
import type { SceneRecovery } from './scene-recovery';

describe('createSceneRecovery', () => {
  let recovery: SceneRecovery;
  const repin = vi.fn();
  const onRecovered = vi.fn();
  const onFailed = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    recovery = createSceneRecovery({ repin, onRecovered, onFailed, answerTimeoutMs: 1000 });
  });

  afterEach(() => {
    recovery.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should ask for one pin however many commands are refused, then recover', () => {
    recovery.noteLost('set_component');
    recovery.noteLost('scene_entities');
    expect(repin).toHaveBeenCalledTimes(1);

    recovery.noteRepinned(true);
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('should recover again when the scene is replaced again', () => {
    recovery.noteLost('set_component');
    recovery.noteRepinned(true);
    recovery.noteLost('set_component');
    recovery.noteRepinned(true);
    expect(repin).toHaveBeenCalledTimes(2);
    expect(onRecovered).toHaveBeenCalledTimes(2);
  });

  it('should warn once while it keeps failing, and again after a recovery', () => {
    recovery.noteLost('scene_entities');
    recovery.noteRepinned(false);
    recovery.noteLost('scene_entities');
    vi.advanceTimersByTime(1000);
    expect(repin).toHaveBeenCalledTimes(2);
    expect(onFailed).toHaveBeenCalledTimes(1);

    recovery.noteLost('scene_entities');
    recovery.noteRepinned(true);
    recovery.noteLost('scene_entities');
    recovery.noteRepinned(false);
    expect(onFailed).toHaveBeenCalledTimes(2);
  });

  describe('when a Stop or a hot reload replaces the scene', () => {
    it('should leave the pin to it', () => {
      recovery.noteReloadStarted(1);
      recovery.noteLost('set_component');
      expect(repin).not.toHaveBeenCalled();

      recovery.noteReloadEnded(1, true);
      recovery.noteLost('set_component');
      expect(repin).toHaveBeenCalledTimes(1);
    });

    it('should wait for the newest reload', () => {
      recovery.noteReloadStarted(1);
      recovery.noteReloadStarted(2);
      recovery.noteReloadEnded(1, true);
      recovery.noteLost('set_component');
      expect(repin).not.toHaveBeenCalled();
    });

    it('should drop the recovery under way', () => {
      recovery.noteLost('set_component');
      recovery.noteReloadStarted(1);
      recovery.noteRepinned(true);
      vi.advanceTimersByTime(5000);
      expect(onRecovered).not.toHaveBeenCalled();
      expect(onFailed).not.toHaveBeenCalled();
    });
  });
});
