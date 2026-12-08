import { createInputFocusBridge } from './input-focus-bridge';

describe('createInputFocusBridge', () => {
  type Listener = (e: any) => void;

  function fakeWindow(withDocument = false) {
    const listeners = new Map<string, Set<Listener>>();
    return {
      dispatched: [] as any[],
      document: withDocument
        ? {
            dispatched: [] as any[],
            body: {
              dispatched: [] as any[],
              dispatchEvent(e: any) {
                (this as any).dispatched.push(e);
                return true;
              },
            },
            dispatchEvent(e: any) {
              (this as any).dispatched.push(e);
              return true;
            },
          }
        : undefined,
      addEventListener: (type: string, fn: Listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: Listener) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(e: any) {
        (this as any).dispatched.push(e);
        return true;
      },
      emit(type: string, e: any) {
        for (const fn of listeners.get(type) ?? []) fn(e);
      },
      count(type: string) {
        return listeners.get(type)?.size ?? 0;
      },
    };
  }

  const keyEvent = (key: string, extra: Partial<KeyboardEvent> = {}) => {
    let defaultPrevented = false;
    return {
      type: 'keydown',
      key,
      code: key,
      keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 46,
      which: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 46,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault: () => {
        defaultPrevented = true;
      },
      get defaultPrevented() {
        return defaultPrevented;
      },
      ...extra,
    };
  };

  let engineWindow: ReturnType<typeof fakeWindow>;
  let hostWindow: ReturnType<typeof fakeWindow>;
  let iframe: { focused: number; focus: () => void };
  let disconnect: () => void;
  let armed: boolean;

  beforeEach(() => {
    armed = false;
    engineWindow = fakeWindow();
    hostWindow = fakeWindow(true);
    iframe = {
      focused: 0,
      focus() {
        this.focused++;
      },
    };
    disconnect = createInputFocusBridge({
      engineWindow: engineWindow as unknown as Window,
      hostWindow: hostWindow as unknown as Window,
      iframe: iframe as unknown as HTMLIFrameElement,
      isTransformInputArmed: () => armed,
    });
  });

  afterEach(() => disconnect());

  it('should re-dispatch a bare editor shortcut key onto the host body (bubbling)', () => {
    engineWindow.emit('keydown', keyEvent('f'));
    expect(hostWindow.document!.body.dispatched).toHaveLength(1);
    expect(hostWindow.dispatched).toHaveLength(0);
    expect(hostWindow.document!.body.dispatched[0].key).toBe('f');
    expect(hostWindow.document!.body.dispatched[0].bubbles).toBe(true);
  });

  it('should NOT forward bare movement keys (they stay engine-only)', () => {
    for (const k of ['w', 'a', 's', 'd', ' ']) engineWindow.emit('keydown', keyEvent(k));
    expect(hostWindow.document!.body.dispatched).toHaveLength(0);
  });

  it('should forward modifier combos (e.g. Ctrl+Z undo) and preventDefault the browser default', () => {
    const e = keyEvent('z', { ctrlKey: true });
    engineWindow.emit('keydown', e);
    expect(e.defaultPrevented).toBe(true);
    expect(hostWindow.document!.body.dispatched).toHaveLength(1);
    expect(hostWindow.document!.body.dispatched[0].key).toBe('z');
    expect(hostWindow.document!.body.dispatched[0].ctrlKey).toBe(true);
    expect(hostWindow.document!.body.dispatched[0].keyCode).toBe('Z'.charCodeAt(0));
  });

  it('should NOT preventDefault a bare shortcut key (movement must stay uncancelled)', () => {
    const e = keyEvent('f');
    engineWindow.emit('keydown', e);
    expect(e.defaultPrevented).toBe(false);
  });

  it('should forward the bare gizmo tool keys', () => {
    for (const k of ['m', 'g', 'r', 'x']) engineWindow.emit('keydown', keyEvent(k));
    expect(hostWindow.document!.body.dispatched.map((e: any) => e.key)).toEqual([
      'm',
      'g',
      'r',
      'x',
    ]);
  });

  it('should NOT forward axis letters, digits or Enter while the transform entry is closed', () => {
    for (const k of ['y', 'z', '1', '5', '.', '-', 'Enter', 'Escape']) {
      engineWindow.emit('keydown', keyEvent(k));
    }
    expect(hostWindow.document!.body.dispatched).toHaveLength(0);
  });

  it('should forward axis letters, digits and Enter once the transform entry is armed', () => {
    armed = true;
    for (const k of ['y', '1', '5', 'Enter']) engineWindow.emit('keydown', keyEvent(k));
    expect(hostWindow.document!.body.dispatched.map((e: any) => e.key)).toEqual([
      'y',
      '1',
      '5',
      'Enter',
    ]);
  });

  it('should keep movement keys engine-only even while the transform entry is armed', () => {
    armed = true;
    for (const k of ['w', 'a', 's', 'd', ' ']) engineWindow.emit('keydown', keyEvent(k));
    expect(hostWindow.document!.body.dispatched).toHaveLength(0);
  });

  it('should forward Shift+C, the camera toggle', () => {
    engineWindow.emit('keydown', keyEvent('C', { code: 'KeyC', shiftKey: true }));
    expect(hostWindow.document!.body.dispatched).toHaveLength(1);
    expect(hostWindow.document!.body.dispatched[0].shiftKey).toBe(true);
    expect(hostWindow.document!.body.dispatched[0].keyCode).toBe('C'.charCodeAt(0));
  });

  it('should NOT forward a bare C (ordinary scene input)', () => {
    engineWindow.emit('keydown', keyEvent('c', { code: 'KeyC' }));
    expect(hostWindow.document!.body.dispatched).toHaveLength(0);
  });

  describe('when editing is off (Interact)', () => {
    let interactHost: ReturnType<typeof fakeWindow>;
    let interactEngine: ReturnType<typeof fakeWindow>;
    let disconnectInteract: () => void;

    beforeEach(() => {
      interactEngine = fakeWindow();
      interactHost = fakeWindow(true);
      disconnectInteract = createInputFocusBridge({
        engineWindow: interactEngine as unknown as Window,
        hostWindow: interactHost as unknown as Window,
        isEditingEnabled: () => false,
      });
    });

    afterEach(() => disconnectInteract());

    it('should still forward Shift+C so the camera can change while the scene runs', () => {
      interactEngine.emit('keydown', keyEvent('C', { code: 'KeyC', shiftKey: true }));
      expect(interactHost.document!.body.dispatched).toHaveLength(1);
    });

    it('should not forward a bare editor shortcut', () => {
      interactEngine.emit('keydown', keyEvent('f'));
      expect(interactHost.document!.body.dispatched).toHaveLength(0);
    });
  });

  it('should refocus the iframe on viewport pointer-down', () => {
    engineWindow.emit('pointerdown', {});
    expect(iframe.focused).toBe(1);
  });

  it('should detach all listeners on disconnect', () => {
    disconnect();
    expect(engineWindow.count('keydown')).toBe(0);
    expect(engineWindow.count('keyup')).toBe(0);
    expect(engineWindow.count('pointerdown')).toBe(0);
  });
});
