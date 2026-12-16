import { createModifierTracker } from './modifier-tracker';

/**
 * The modifier tracker reads Shift / Ctrl / Cmd from the same-origin engine window, so a
 * viewport pick (which the agent reports without DOM modifiers) can become a multi-select.
 * Driven with a fake window that records listeners.
 */
describe('createModifierTracker', () => {
  // A minimal fake Window that records listeners and can dispatch to them.
  function fakeWindow() {
    const listeners = new Map<string, Set<EventListener>>();
    return {
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      fire: (type: string, event: unknown) => {
        for (const fn of listeners.get(type) ?? []) fn(event as Event);
      },
      count: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
    };
  }

  const NO_KEYS = { shiftKey: false, ctrlKey: false, metaKey: false };

  let engine: ReturnType<typeof fakeWindow>;
  let tracker: ReturnType<typeof createModifierTracker>;

  beforeEach(() => {
    engine = fakeWindow();
    tracker = createModifierTracker({ engineWindow: engine as unknown as Window });
  });

  afterEach(() => tracker.disconnect());

  it.each(['shiftKey', 'ctrlKey', 'metaKey'])('should count a press with %s as multi', key => {
    engine.fire('pointerdown', { ...NO_KEYS, button: 0, [key]: true });
    expect(tracker.isMultiSelect()).toBe(true);
    engine.fire('pointerdown', { ...NO_KEYS, button: 0 });
    expect(tracker.isMultiSelect()).toBe(false);
  });

  it('should keep the press as multi when the key is up before its pick arrives', () => {
    engine.fire('pointerdown', { ...NO_KEYS, button: 0, shiftKey: true });
    engine.fire('keyup', NO_KEYS);
    expect(tracker.isMultiSelect()).toBe(true);
  });

  it('should ignore the buttons that never pick', () => {
    engine.fire('pointerdown', { ...NO_KEYS, button: 2, shiftKey: true });
    expect(tracker.isMultiSelect()).toBe(false);
  });

  it('should report Shift while it is held in the viewport', () => {
    const onShift = vi.fn();
    tracker.onShiftChange(onShift);
    engine.fire('keydown', { ...NO_KEYS, shiftKey: true });
    expect(tracker.isShift()).toBe(true);
    engine.fire('keyup', NO_KEYS);
    expect(tracker.isShift()).toBe(false);
    expect(onShift).toHaveBeenCalledTimes(2);
  });

  it('should clear Shift on blur (a swallowed keyup must not strand it)', () => {
    engine.fire('keydown', { ...NO_KEYS, shiftKey: true });
    engine.fire('blur', {});
    expect(tracker.isShift()).toBe(false);
  });

  it('should move to the new window when the engine reboots', () => {
    const next = fakeWindow();
    tracker.retarget(next as unknown as Window);
    expect(engine.count()).toBe(0);
    next.fire('pointerdown', { ...NO_KEYS, button: 0, shiftKey: true });
    expect(tracker.isMultiSelect()).toBe(true);
  });

  it('should detach all listeners on disconnect', () => {
    expect(engine.count()).toBeGreaterThan(0);
    tracker.disconnect();
    expect(engine.count()).toBe(0);
  });
});
