import type { Entity } from '@dcl/ecs';
import hotkeys from 'hotkeys-js';

import type { EditorCameraMode, ToolPointerEvent } from '../types';
import { encodeEditorMeshPut } from '@dcl/inspector-bevy-protocol';

import { createInputFocusBridge } from './input-focus-bridge';
import { createBevyToolSurface, editorMeshOf, instancesCommand } from './tool-surface-bridge';

/**
 * Bevy's tool surface: the editor agent streams pointer rays and draws overlay lines
 * over the editor bus, the page's DOM supplies the buttons, and preview models and
 * hiding go through the forward bridge. Driven with a fake channel and event targets.
 */
describe('editorMeshOf', () => {
  it('should send each part its material colour after its roughness', () => {
    const data = editorMeshOf({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
      color: [1, 1, 1, 1],
      shading: 'lit',
      parts: [
        {
          indices: new Uint32Array([0, 1, 2]),
          roughness: 0.3,
          color: [0.55, 0.5, 0.45, 1],
          doubleSided: true,
        },
      ],
    });
    const bytes = encodeEditorMeshPut(data);
    const view = new DataView(bytes.buffer);
    const part = 64 + 9 * 4;
    expect(bytes[part + 4]).toBe(1 | 2);
    expect(view.getFloat32(part + 8, true)).toBeCloseTo(0.3);
    const color = [0, 1, 2, 3].map(i => view.getFloat32(part + 12 + i * 4, true));
    color.forEach((c, i) => expect(c).toBeCloseTo([0.55, 0.5, 0.45, 1][i]));
    expect(view.getUint32(part + 28, true)).toBe(0);
    expect(bytes.length).toBe(part + 28 + 12);
  });
});

/** The renderer's camera toggle: `setMode` is what the toolbar and Shift+C do. */
const editorCamera = (mode: EditorCameraMode = 'avatar') => {
  const handlers = new Set<(mode: EditorCameraMode) => void>();
  return {
    getMode: () => mode,
    setMode(next: EditorCameraMode) {
      mode = next;
      for (const handler of handlers) handler(next);
    },
    onModeChange(handler: (mode: EditorCameraMode) => void) {
      handlers.add(handler);
      return () => void handlers.delete(handler);
    },
    listening: () => handlers.size,
  };
};

describe('createBevyToolSurface', () => {
  let posted: any[];
  let onmessage: ((ev: { data: unknown }) => void) | null;
  let forward: {
    setGltfOverride: ReturnType<typeof vi.fn>;
    setToolHidden: ReturnType<typeof vi.fn>;
  };
  let engineWindow: EventTarget;
  let hostWindow: EventTarget;
  let iframe: EventTarget;
  let events: ToolPointerEvent[];
  let surface: ReturnType<typeof createBevyToolSurface>;

  const channel = {
    postMessage: (m: unknown) => posted.push(m),
    set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
      onmessage = fn;
    },
    get onmessage() {
      return onmessage;
    },
    close() {},
  };

  const ray = { origin: { x: 1, y: 10, z: 2 }, direction: { x: 0, y: -1, z: 0 } };
  const sendRay = () => onmessage?.({ data: { to: 'page', msg: { kind: 'tool-ray', ...ray } } });
  const press = (target: EventTarget, type: string, button = 0, buttons = 0) =>
    target.dispatchEvent(Object.assign(new Event(type), { button, buttons }));
  const sent = (kind: string) => posted.map(p => p.msg).filter(m => m.kind === kind);

  beforeEach(() => {
    posted = [];
    onmessage = null;
    events = [];
    forward = { setGltfOverride: vi.fn(), setToolHidden: vi.fn() };
    engineWindow = new EventTarget();
    hostWindow = new EventTarget();
    iframe = new EventTarget();
    surface = createBevyToolSurface({
      editorCamera: editorCamera(),
      forward: () => forward,
      modifiers: () => ({ shift: true, ctrl: false, alt: false }),
      engineWindow: engineWindow as unknown as Window,
      hostWindow: hostWindow as unknown as Window,
      iframe: iframe as unknown as HTMLElement,
      channel,
    });
  });

  afterEach(() => {
    surface.disconnect();
  });

  it('should pass on keys the host window gets while the pointer is over the viewport', () => {
    const keys: string[] = [];
    surface.onKey?.(event => void keys.push(event.key));
    const key = (k: string) =>
      hostWindow.dispatchEvent(Object.assign(new Event('keydown'), { key: k }));

    key('1');
    sendRay();
    key('2');
    iframe.dispatchEvent(new Event('pointerleave'));
    key('3');

    expect(keys).toEqual(['2']);
  });

  it('should pass on a release after the pointer left the viewport', () => {
    const keys: string[] = [];
    surface.onKey?.(event => void keys.push(`${event.key} ${event.phase}`));
    sendRay();
    const send = (type: string) =>
      hostWindow.dispatchEvent(Object.assign(new Event(type), { key: 'b' }));
    send('keydown');
    iframe.dispatchEvent(new Event('pointerleave'));
    send('keyup');
    expect(keys).toEqual(['b down', 'b up']);
  });

  describe('when the engine’s shortcut keys are copied to the host', () => {
    let stop: () => void;
    let both: ReturnType<typeof createBevyToolSurface>;
    let shortcuts: string[];
    let toolOpen: boolean;
    const onShortcut = (event: KeyboardEvent) => void shortcuts.push(event.key);
    const press = (key: string, repeat = false) =>
      engineWindow.dispatchEvent(new KeyboardEvent('keydown', { key, repeat, cancelable: true }));

    beforeEach(() => {
      surface.disconnect();
      shortcuts = [];
      toolOpen = true;
      both = createBevyToolSurface({
        editorCamera: editorCamera(),
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        engineWindow: engineWindow as unknown as Window,
        hostWindow: window,
        iframe: iframe as unknown as HTMLElement,
        channel,
      });
      stop = createInputFocusBridge({
        engineWindow: engineWindow as unknown as Window,
        isToolActive: () => toolOpen,
      });
      document.body.addEventListener('keydown', onShortcut);
      sendRay();
    });
    afterEach(() => {
      stop();
      both.disconnect();
      document.body.removeEventListener('keydown', onShortcut);
    });

    it('should give a tool each press once, and the editor only those no tool used', () => {
      const keys: string[] = [];
      both.onKey?.(event => {
        keys.push(event.key);
        return event.key === 'x';
      });
      press('x');
      press('x', true);
      press('g');
      expect(keys).toEqual(['x', 'g']);
      expect(shortcuts).toEqual(['g']);
    });

    describe('and Escape is pressed in the viewport', () => {
      let drawing: boolean;
      let done: string[];
      const send = (type: string, key: string, keyCode: number, repeat = false) =>
        engineWindow.dispatchEvent(
          new KeyboardEvent(type, { key, code: key, keyCode, repeat, cancelable: true } as object),
        );
      const tap = (key: string, keyCode: number) => {
        send('keydown', key, keyCode);
        send('keydown', key, keyCode, true);
        send('keyup', key, keyCode);
      };

      beforeEach(() => {
        done = [];
        drawing = true;
        const offKey = both.onKey!(event => {
          if (event.key !== 'Escape' || event.phase === 'up' || !drawing) return false;
          drawing = false;
          done.push('cancel');
          return true;
        });
        hotkeys('esc', () => {
          if (!toolOpen) return;
          toolOpen = false;
          offKey();
          done.push('close');
        });
        hotkeys('f', () => void done.push('focus'));
      });
      afterEach(() => {
        hotkeys.unbind('esc');
        hotkeys.unbind('f');
      });

      it('should cancel what the tool draws, then close it, one step a press', () => {
        tap('Escape', 27);
        expect(done).toEqual(['cancel']);
        tap('Escape', 27);
        expect(done).toEqual(['cancel', 'close']);
      });

      it('should only end the camera’s turn while the right button is held, then close the tool', () => {
        drawing = false;
        engineWindow.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 2 }));
        tap('Escape', 27);
        expect(done).toEqual([]);
        tap('Escape', 27);
        expect(done).toEqual(['close']);
      });

      it('should leave the editor’s other shortcuts working once the tool is closed', () => {
        drawing = false;
        tap('Escape', 27);
        tap('f', 70);
        expect(done.filter(step => step !== 'focus')).toEqual(['close']);
        expect(done).toContain('focus');
      });
    });
  });

  describe('whenModelShown', () => {
    const surfaceAnswering = (answer: (cmd: string, args: string[]) => Promise<string>) => {
      surface.disconnect();
      surface = createBevyToolSurface({
        editorCamera: editorCamera(),
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        engineWindow: engineWindow as unknown as Window,
        channel,
        console: answer,
      });
    };

    it('should ask the engine to answer once the entity shows the model', async () => {
      const asked: string[][] = [];
      surfaceAnswering((cmd, args) => {
        asked.push([cmd, ...args]);
        return Promise.resolve(cmd === 'model_ready' ? 'shown a.glb' : 'editor_mesh 1');
      });
      await expect(surface.whenModelShown!(512, 'assets/a.glb')).resolves.toBe('shown');
      expect(asked).toContainEqual(['model_ready', '512', 'assets/a.glb', '5000']);
    });

    it('should load a model again that is late, and report it when it is late again', async () => {
      const reloadModel = vi.fn();
      forward.reloadModel = reloadModel;
      const waits: string[] = [];
      surfaceAnswering((cmd, args) => {
        if (cmd !== 'model_ready') return Promise.resolve('editor_mesh 1');
        waits.push(args[2]);
        return Promise.reject(new Error('assets/a.glb not shown in time'));
      });
      await expect(surface.whenModelShown!(512, 'assets/a.glb')).resolves.toBe('failed');
      expect(reloadModel).toHaveBeenCalledWith(512, 'assets/a.glb');
      expect(waits).toEqual(['5000', '10000', '10000', '10000']);
    });

    it('should report the model shown once it loaded again', async () => {
      forward.reloadModel = vi.fn();
      let late = true;
      surfaceAnswering(cmd => {
        if (cmd !== 'model_ready') return Promise.resolve('editor_mesh 1');
        if (!late) return Promise.resolve('shown a.glb');
        late = false;
        return Promise.reject(new Error('assets/a.glb not shown in time'));
      });
      await expect(surface.whenModelShown!(512, 'assets/a.glb')).resolves.toBe('shown');
    });

    it('should load again a model that could not load, and report it shown once it does', async () => {
      const reloadModel = vi.fn();
      forward.reloadModel = reloadModel;
      let failed = false;
      surfaceAnswering(cmd => {
        if (cmd !== 'model_ready') return Promise.resolve('editor_mesh 1');
        if (failed) return Promise.resolve('shown a.glb');
        failed = true;
        return Promise.reject(new Error('assets/a.glb could not load'));
      });
      await expect(surface.whenModelShown!(512, 'assets/a.glb')).resolves.toBe('shown');
      expect(reloadModel).toHaveBeenCalledTimes(1);
    });

    it('should report a model that still could not load after its reloads', async () => {
      vi.useFakeTimers();
      try {
        const reloadModel = vi.fn();
        forward.reloadModel = reloadModel;
        surfaceAnswering(cmd =>
          cmd === 'model_ready'
            ? Promise.reject(new Error('assets/a.glb could not load'))
            : Promise.resolve('editor_mesh 1'),
        );
        const result = surface.whenModelShown!(512, 'assets/a.glb');
        await vi.runAllTimersAsync();
        await expect(result).resolves.toBe('failed');
        expect(reloadModel).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should leave an engine without the command to the usual swap time', async () => {
      surfaceAnswering(cmd =>
        cmd === 'model_ready'
          ? Promise.reject(new Error('unknown command /model_ready'))
          : Promise.resolve('editor_mesh 1'),
      );
      await expect(surface.whenModelShown!(512, 'assets/a.glb')).resolves.toBe('unsupported');
    });
  });

  it('should ask for model previews', () => {
    expect(surface.preview).toBe('model');
  });

  describe('when a tool listens to the pointer', () => {
    beforeEach(() => {
      surface.onPointer(e => events.push(e));
    });

    it('should ask the agent to stream rays', () => {
      expect(sent('set-tool-pointer')).toEqual([
        { kind: 'set-tool-pointer', capture: false, stream: true },
      ]);
    });

    it('should report each ray as a move with the live modifiers', () => {
      sendRay();
      expect(events).toEqual([
        { phase: 'move', ray, button: -1, modifiers: { shift: true, ctrl: false, alt: false } },
      ]);
    });

    it('should take Shift and Ctrl from the press itself over a remembered key state', () => {
      // The remembered state says Shift is held (a release it missed); the press says not.
      sendRay();
      engineWindow.dispatchEvent(
        Object.assign(new Event('pointerdown'), { button: 0, shiftKey: false, ctrlKey: false }),
      );
      expect(events.at(-1)).toMatchObject({
        phase: 'down',
        modifiers: { shift: false, ctrl: false },
      });
    });

    it('should report the keys of the latest pointer move with the next ray', () => {
      engineWindow.dispatchEvent(
        Object.assign(new Event('pointermove'), { shiftKey: false, metaKey: true }),
      );
      sendRay();
      expect(events.at(-1)?.modifiers).toEqual({ shift: false, ctrl: true, alt: false });
    });

    it('should turn a press and a release in the engine into down and up at the last ray', () => {
      sendRay();
      press(engineWindow, 'pointerdown');
      press(engineWindow, 'pointerup');
      expect(events.map(e => [e.phase, e.button, e.ray])).toEqual([
        ['move', -1, ray],
        ['down', 0, ray],
        ['up', 0, ray],
      ]);
    });

    it('should hold a press made before any ray arrived until the first ray', () => {
      press(engineWindow, 'pointerdown');
      expect(events).toEqual([]);
      sendRay();
      expect(events.map(e => [e.phase, e.button, e.ray])).toEqual([
        ['down', 0, ray],
        ['move', -1, ray],
      ]);
    });

    it('should drop a press released before any ray arrived', () => {
      press(engineWindow, 'pointerdown');
      press(engineWindow, 'pointerup');
      sendRay();
      expect(events.map(e => e.phase)).toEqual(['move']);
    });

    it('should hold every button pressed before any ray arrived until the first ray', () => {
      press(engineWindow, 'pointerdown', 0, 1);
      press(engineWindow, 'pointermove', 2, 3);
      sendRay();
      expect(events.map(e => [e.phase, e.button])).toEqual([
        ['down', 0],
        ['down', 2],
        ['move', -1],
      ]);
    });

    it('should end a stroke released outside the viewport', () => {
      sendRay();
      press(engineWindow, 'pointerdown');
      press(hostWindow, 'pointerup');
      expect(events.map(e => e.phase)).toEqual(['move', 'down', 'up']);
    });

    it('should end a stroke whose button goes up with another one down', () => {
      sendRay();
      press(engineWindow, 'pointerdown', 0, 1);
      press(engineWindow, 'pointermove', 2, 3);
      press(engineWindow, 'pointermove', 0, 2);
      expect(events.filter(e => e.button === 0).map(e => e.phase)).toEqual(['down', 'up']);
      press(engineWindow, 'pointerup', 2, 0);
      expect(events.filter(e => e.button === 0).map(e => e.phase)).toEqual(['down', 'up']);
    });

    it('should run a stroke whose button goes down with another one down', () => {
      sendRay();
      press(engineWindow, 'pointerdown', 2, 2);
      press(engineWindow, 'pointermove', 0, 3);
      press(engineWindow, 'pointermove', 2, 1);
      press(engineWindow, 'pointerup', 0, 0);
      expect(events.slice(1).map(e => [e.phase, e.button])).toEqual([
        ['down', 2],
        ['down', 0],
        ['up', 2],
        ['up', 0],
      ]);
    });

    it('should end a stroke when the engine loses focus', () => {
      sendRay();
      press(engineWindow, 'pointerdown', 2);
      engineWindow.dispatchEvent(new Event('blur'));
      expect(events.at(-1)).toMatchObject({ phase: 'up', button: 2 });
    });

    it('should not report a release it never saw pressed', () => {
      sendRay();
      press(hostWindow, 'pointerup');
      expect(events.map(e => e.phase)).toEqual(['move']);
    });

    it('should report leave when the pointer leaves the viewport', () => {
      iframe.dispatchEvent(new Event('pointerleave'));
      expect(events.map(e => e.phase)).toEqual(['leave']);
    });

    it('should listen to a rebooted engine window instead of the old one', () => {
      const next = new EventTarget();
      surface.retarget(next as unknown as Window);
      sendRay();
      press(engineWindow, 'pointerdown');
      press(next, 'pointerdown');
      expect(events.map(e => e.phase)).toEqual(['move', 'down']);
    });
  });

  describe('when a tool shows a cursor', () => {
    let parent: { style: { cursor: string } };
    let tool: ReturnType<typeof createBevyToolSurface>;

    beforeEach(() => {
      parent = { style: { cursor: '' } };
      tool = createBevyToolSurface({
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        engineWindow: engineWindow as unknown as Window,
        canvasParent: () => parent as unknown as HTMLElement,
        editorCamera: editorCamera(),
        channel,
      });
      tool.setCursor!('grab');
    });

    afterEach(() => tool.disconnect());

    it('should put it around the canvas, and take it off again', () => {
      expect(parent.style.cursor).toBe('grab');
      tool.setCursor!(null);
      expect(parent.style.cursor).toBe('');
    });

    it('should hide it while the scene runs', () => {
      tool.setSuspended(true);
      expect(parent.style.cursor).toBe('');
      tool.setSuspended(false);
      expect(parent.style.cursor).toBe('grab');
    });

    it('should bring it back on a rebooted engine', () => {
      parent = { style: { cursor: '' } };
      tool.resend();
      expect(parent.style.cursor).toBe('grab');
    });

    it('should leave nothing behind', () => {
      tool.disconnect();
      expect(parent.style.cursor).toBe('');
    });
  });

  const startTool = (tool: ReturnType<typeof createBevyToolSurface>) => {
    tool.onPointer(() => {});
    tool.capturePointer(true);
  };

  describe.each([
    ['a tool works in the viewport', startTool],
    [
      'the free camera edits with no tool',
      (_tool: unknown, camera: ReturnType<typeof editorCamera>) => camera.setMode('free'),
    ],
  ])('the camera button while %s', (_name, startEditing) => {
    let released: ReturnType<typeof vi.fn>;
    let tool: ReturnType<typeof createBevyToolSurface>;
    let engineWin: EventTarget;
    let hostWin: EventTarget;
    let frame: EventTarget;
    let posts: any[];
    const allowed = () =>
      posts
        .map(p => p.msg)
        .filter(m => m.kind === 'set-camera-lock-allowed')
        .map(m => m.allowed);

    beforeEach(() => {
      released = vi.fn();
      posts = [];
      engineWin = new EventTarget();
      hostWin = new EventTarget();
      frame = new EventTarget();
      const camera = editorCamera();
      tool = createBevyToolSurface({
        editorCamera: camera,
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        engineWindow: engineWin as unknown as Window,
        hostWindow: hostWin as unknown as Window,
        iframe: frame as unknown as HTMLElement,
        channel: { ...channel, postMessage: (m: unknown) => posts.push(m) },
        releasePointerLock: released,
      });
      startEditing(tool, camera);
      posts = [];
      released.mockClear();
      press(engineWin, 'pointerdown', 2);
    });

    afterEach(() => tool.disconnect());

    it('should let the engine lock the mouse while the button is held', () => {
      expect(allowed()).toEqual([true]);
      expect(released).not.toHaveBeenCalled();
    });

    it.each([
      ['the button goes up in the viewport', () => press(engineWin, 'pointerup', 2)],
      ['the button goes up outside the viewport', () => press(hostWin, 'pointerup', 2)],
      ['the button goes up with another one down', () => press(engineWin, 'pointermove', 2, 1)],
      [
        'Esc is pressed',
        () => engineWin.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
      ],
      ['the pointer leaves the viewport', () => frame.dispatchEvent(new Event('pointerleave'))],
      ['the engine loses focus', () => engineWin.dispatchEvent(new Event('blur'))],
      ['the app loses focus', () => hostWin.dispatchEvent(new Event('blur'))],
      ['the press is cancelled', () => engineWin.dispatchEvent(new Event('pointercancel'))],
    ])('should give the cursor back when %s', (_, release) => {
      release();
      expect(allowed()).toEqual([true, false]);
      expect(released).toHaveBeenCalledTimes(1);
    });

    it('should keep the press when the focus moves into the engine frame', () => {
      Object.assign(hostWin, { document: { activeElement: { tagName: 'IFRAME' } } });
      hostWin.dispatchEvent(new Event('blur'));
      expect(allowed()).toEqual([true]);
      expect(released).not.toHaveBeenCalled();
    });

    it('should give the cursor back after a quick right click', () => {
      press(engineWin, 'pointerup', 2);
      press(engineWin, 'pointerdown', 2);
      press(engineWin, 'pointerup', 2);
      expect(allowed()).toEqual([true, false, true, false]);
      expect(released).toHaveBeenCalledTimes(2);
    });

    it('should let the engine lock the mouse for a press made with another button down', () => {
      press(engineWin, 'pointerup', 2);
      press(engineWin, 'pointerdown', 0, 1);
      press(engineWin, 'pointermove', 2, 3);
      expect(allowed()).toEqual([true, false, true]);
      press(engineWin, 'pointermove', 2, 1);
      expect(allowed()).toEqual([true, false, true, false]);
    });

    it.each([
      [
        'Esc',
        () => engineWin.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
      ],
      ['leaving the viewport', () => frame.dispatchEvent(new Event('pointerleave'))],
    ])('should not bring back a hold that %s ended when the pointer moves on', (_, end) => {
      press(engineWin, 'pointermove', 0, 3);
      end();
      press(engineWin, 'pointermove', -1, 3);
      expect(allowed()).toEqual([true, false]);
    });

    it('should leave the brush button alone', () => {
      press(engineWin, 'pointerup', 2);
      released.mockClear();
      press(engineWin, 'pointerdown', 0);
      press(engineWin, 'pointerup', 0);
      expect(allowed()).toEqual([true, false]);
      expect(released).not.toHaveBeenCalled();
    });

    it('should keep the lock of a quick right click while the scene runs', () => {
      tool.setSuspended(true);
      press(engineWin, 'pointerup', 2);
      expect(allowed()).toEqual([true]);
      expect(released).not.toHaveBeenCalled();
    });

    it('should end that lock when editing resumes', () => {
      tool.setSuspended(true);
      press(engineWin, 'pointerup', 2);
      tool.setSuspended(false);
      expect(allowed()).toEqual([true, false]);
      expect(released).toHaveBeenCalledTimes(1);
    });

    it('should tell a rebooted agent whether a lock is allowed', () => {
      tool.resend();
      expect(allowed()).toEqual([true, true]);
    });

    it('should end a lock made before the agent was ready', () => {
      press(engineWin, 'pointerup', 2);
      tool.resend();
      expect(allowed()).toEqual([true, false, false]);
    });
  });

  describe('the camera button in the player camera', () => {
    let released: ReturnType<typeof vi.fn>;
    let player: ReturnType<typeof createBevyToolSurface>;
    let camera: ReturnType<typeof editorCamera>;
    let engineWin: EventTarget;

    beforeEach(() => {
      released = vi.fn();
      engineWin = new EventTarget();
      camera = editorCamera('free');
      player = createBevyToolSurface({
        editorCamera: camera,
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        engineWindow: engineWin as unknown as Window,
        channel,
        releasePointerLock: released,
      });
      camera.setMode('avatar');
      posted = [];
      released.mockClear();
      press(engineWin, 'pointerdown', 2);
      press(engineWin, 'pointerup', 2);
    });

    afterEach(() => player.disconnect());

    it('should start from the camera the renderer has', () => {
      const free = createBevyToolSurface({
        editorCamera: editorCamera('free'),
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        channel,
      });
      expect(sent('set-camera-lock-allowed')).toEqual([
        { kind: 'set-camera-lock-allowed', allowed: false },
      ]);
      free.disconnect();
    });

    it('should keep the lock of a quick right click', () => {
      expect(sent('set-camera-lock-allowed')).toEqual([]);
      expect(released).not.toHaveBeenCalled();
    });

    it('should stop following the camera once disconnected', () => {
      player.disconnect();
      expect(camera.listening()).toBe(0);
    });

    it.each([
      ['the free camera', () => camera.setMode('free')],
      ['a tool', () => startTool(player)],
    ])('should end that lock on a change to %s', (_, change) => {
      change();
      expect(sent('set-camera-lock-allowed')).toEqual([
        { kind: 'set-camera-lock-allowed', allowed: false },
      ]);
      expect(released).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the last listener leaves', () => {
    it('should ask the agent to stop streaming', () => {
      const off = surface.onPointer(() => {});
      off();
      expect(sent('set-tool-pointer').at(-1)).toEqual({
        kind: 'set-tool-pointer',
        capture: false,
        stream: false,
      });
    });
  });

  describe('when drawing overlays', () => {
    it('should send a ring as a closed polyline', () => {
      surface.setOverlay('brush', [
        { kind: 'ring', center: { x: 0, y: 1, z: 0 }, radius: 2, color: [1, 1, 0] },
      ]);
      const [msg] = sent('set-tool-overlay');
      expect(msg.id).toBe('brush');
      const { points } = msg.lines[0];
      expect(points[0].x).toBeCloseTo(points.at(-1).x);
      expect(points[0].z).toBeCloseTo(points.at(-1).z);
      for (const p of points) {
        expect(Math.hypot(p.x, p.z)).toBeCloseTo(2);
        expect(p.y).toBe(1);
      }
    });

    it('should clear an overlay once and not again', () => {
      surface.setOverlay('brush', [
        {
          kind: 'polyline',
          points: [
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
          ],
          color: [1, 1, 1],
        },
      ]);
      surface.setOverlay('brush', null);
      surface.setOverlay('brush', null);
      expect(sent('set-tool-overlay').map(m => m.lines.length)).toEqual([1, 0]);
    });
  });

  describe('when showing preview models and hiding entities', () => {
    const entity = 512 as Entity;

    it('should pass them to the forward bridge', () => {
      surface.setPreviewModel!(entity, 'assets/terrain/chunks/0_0.abc.glb');
      surface.setEntitiesHidden([entity], true);
      expect(forward.setGltfOverride).toHaveBeenCalledWith(
        entity,
        'assets/terrain/chunks/0_0.abc.glb',
      );
      expect(forward.setToolHidden).toHaveBeenCalledWith([entity], true);
    });

    it('should send them again, with the pointer mode and overlays, to a rebooted agent', () => {
      surface.onPointer(() => {});
      surface.setOverlay('brush', [
        {
          kind: 'polyline',
          points: [
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
          ],
          color: [1, 1, 1],
        },
      ]);
      surface.setPreviewModel!(entity, 'a.glb');
      surface.setEntitiesHidden([entity], true);
      posted = [];
      forward.setGltfOverride.mockClear();
      forward.setToolHidden.mockClear();

      surface.resend();

      expect(sent('set-tool-pointer')).toHaveLength(1);
      expect(sent('set-tool-overlay')).toHaveLength(1);
      expect(forward.setGltfOverride).toHaveBeenCalledWith(entity, 'a.glb');
      expect(forward.setToolHidden).toHaveBeenCalledWith([entity], true);
    });

    it('should not resend a preview model the tool reset', () => {
      surface.setPreviewModel!(entity, 'a.glb');
      surface.setPreviewModel!(entity, null);
      forward.setGltfOverride.mockClear();
      surface.resend();
      expect(forward.setGltfOverride).not.toHaveBeenCalled();
    });
  });

  describe('when disconnected', () => {
    it('should clear its overlays and stop the agent streaming', () => {
      surface.onPointer(() => {});
      surface.setOverlay('brush', [
        {
          kind: 'polyline',
          points: [
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
          ],
          color: [1, 1, 1],
        },
      ]);
      posted = [];
      surface.disconnect();
      expect(sent('set-tool-pointer')).toEqual([
        { kind: 'set-tool-pointer', capture: false, stream: false },
      ]);
      expect(sent('set-tool-overlay')).toEqual([
        { kind: 'set-tool-overlay', id: 'brush', lines: [] },
      ]);
    });
  });

  describe('live meshes', () => {
    const mesh = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
      color: [1, 1, 1, 1] as [number, number, number, number],
    };
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    let calls: string[][];
    let replies: Array<() => void>;

    const start = (version: string | Error) => {
      surface.disconnect();
      calls = [];
      replies = [];
      surface = createBevyToolSurface({
        editorCamera: editorCamera(),
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        engineWindow: engineWindow as unknown as Window,
        channel,
        console: (cmd, args) => {
          calls.push([cmd, ...args.slice(0, 2)]);
          if (args[0] === 'version') {
            return version instanceof Error ? Promise.reject(version) : Promise.resolve(version);
          }
          return new Promise(resolve => replies.push(() => resolve('ok')));
        },
      });
    };

    describe('when the engine answers the current version', () => {
      beforeEach(async () => {
        start('editor_mesh 1');
        await flush();
      });

      it('should ask for raw meshes', () => {
        expect(surface.preview).toBe('mesh');
      });

      it('should put a mesh by id', () => {
        surface.setPreviewMesh('chunk', mesh);
        expect(calls.at(-1)).toEqual(['editor_mesh', 'put', 'chunk']);
      });

      it('should keep one command in flight per id and send only the newest waiting one', async () => {
        surface.setPreviewMesh('chunk', mesh);
        surface.setPreviewMesh('chunk', mesh);
        surface.setPreviewMesh('chunk', null);
        expect(calls.filter(c => c[1] !== 'version')).toEqual([['editor_mesh', 'put', 'chunk']]);
        replies.shift()!();
        await flush();
        expect(calls.at(-1)).toEqual(['editor_mesh', 'remove', 'chunk']);
      });

      it('should take only lines and handles away for a picture, and bring them back', async () => {
        const settleReply = async () => {
          replies.splice(0).forEach(reply => reply());
          await flush();
        };
        surface.setPreviewMesh('wall', { ...mesh, shading: 'lit' });
        surface.setPreviewMesh('edges', { ...mesh, shading: 'unlit' });
        await settleReply();
        calls.length = 0;
        surface.setMarksVisible(false);
        await settleReply();
        surface.setPreviewMesh('edges', { ...mesh, shading: 'unlit' });
        await settleReply();
        expect(calls.every(call => call[1] === 'remove' && call[2] === 'edges')).toBe(true);
        expect(calls.length).toBeGreaterThan(0);
        surface.setMarksVisible(true);
        expect(calls.at(-1)).toEqual(['editor_mesh', 'put', 'edges']);
      });

      it('should remove its meshes on disconnect', () => {
        surface.setPreviewMesh('a', mesh);
        replies.shift()!();
        return flush().then(() => {
          surface.disconnect();
          expect(calls.at(-1)).toEqual(['editor_mesh', 'remove', 'a']);
        });
      });
    });

    describe('when the engine lacks the command', () => {
      beforeEach(async () => {
        start(new Error('unknown command'));
        await flush();
      });

      it('should fall back to model previews and send no mesh', () => {
        surface.setPreviewMesh('chunk', mesh);
        expect(surface.preview).toBe('model');
        expect(calls.filter(c => c[0] === 'editor_mesh')).toEqual([['editor_mesh', 'version']]);
      });
    });

    describe('when the engine answers another version', () => {
      beforeEach(async () => {
        start('editor_mesh 2');
        await flush();
      });

      it('should fall back to model previews', () => {
        expect(surface.preview).toBe('model');
      });
    });
  });

  describe('copies of a model', () => {
    const at = (x: number) => ({
      position: { x, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    });
    const set = (...xs: number[]) => ({
      src: 'models/pine.glb',
      instances: new Map(xs.map((x, i) => [i + 1, at(x)])),
    });
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    let calls: string[][];
    let replies: Array<(ok: boolean) => void>;

    const start = (version: string) => {
      surface.disconnect();
      calls = [];
      replies = [];
      surface = createBevyToolSurface({
        editorCamera: editorCamera(),
        forward: () => forward,
        modifiers: () => ({ shift: false, ctrl: false, alt: false }),
        engineWindow: engineWindow as unknown as Window,
        channel,
        console: (cmd, args) => {
          if (args[0] === 'version')
            return Promise.resolve(cmd === 'editor_instances' ? version : '');
          calls.push([cmd, ...args.slice(0, 2)]);
          return new Promise((resolve, reject) =>
            replies.push(ok => (ok ? resolve('ok') : reject(new Error('no set')))),
          );
        },
      });
    };

    describe('instancesCommand', () => {
      it('should put a new set whole, and nothing when nothing changed', () => {
        expect(instancesCommand('a', undefined, set(1, 2))?.slice(0, 2)).toEqual(['put', 'a']);
        expect(instancesCommand('a', set(1, 2), set(1, 2))).toBeNull();
      });

      it('should patch the copies that moved, came or went', () => {
        const before = set(1, 2, 3, 4, 5);
        const after = set(1, 2, 3, 9);
        expect(instancesCommand('a', before, after)?.slice(0, 2)).toEqual(['patch', 'a']);
      });

      it('should put the set again for another model, and remove a cleared one', () => {
        const other = { ...set(1), src: 'models/fern.glb' };
        expect(instancesCommand('a', set(1), other)?.[0]).toBe('put');
        expect(instancesCommand('a', set(1), null)).toEqual(['remove', 'a']);
        expect(instancesCommand('a', undefined, null)).toBeNull();
      });
    });

    describe('when the engine draws them', () => {
      beforeEach(async () => {
        start('editor_instances 1');
        await flush();
      });

      it('should say so, and send the newest set after the one in flight as a patch', async () => {
        expect(surface.instancing).toBe(true);
        surface.setInstances!('pines', set(1, 2, 3));
        surface.setInstances!('pines', set(1, 2, 4));
        surface.setInstances!('pines', set(1, 2, 5));
        expect(calls).toEqual([['editor_instances', 'put', 'pines']]);
        replies.shift()!(true);
        await flush();
        expect(calls.at(-1)).toEqual(['editor_instances', 'patch', 'pines']);
      });

      it('should send a set whole again once the engine lost it', async () => {
        surface.setInstances!('pines', set(1, 2, 3));
        replies.shift()!(true);
        await flush();
        surface.setInstances!('pines', set(1, 2, 4));
        replies.shift()!(false);
        await flush();
        expect(calls.at(-1)).toEqual(['editor_instances', 'put', 'pines']);
      });

      it('should remove its sets on disconnect', async () => {
        surface.setInstances!('pines', set(1));
        replies.shift()!(true);
        await flush();
        surface.disconnect();
        expect(calls.at(-1)).toEqual(['editor_instances', 'remove', 'pines']);
      });
    });

    describe('when a model is not in the engine yet', () => {
      afterEach(() => vi.useRealTimers());

      it('should load it again with every copy once it failed, until it is ready', async () => {
        vi.useFakeTimers();
        const states = ['loading', 'failed Path not found: models/pine.glb', 'ready 3'];
        const sent: string[][] = [];
        surface.disconnect();
        surface = createBevyToolSurface({
          editorCamera: editorCamera(),
          forward: () => forward,
          modifiers: () => ({ shift: false, ctrl: false, alt: false }),
          engineWindow: engineWindow as unknown as Window,
          channel,
          console: async (cmd, args) => {
            if (args[0] === 'version')
              return cmd === 'editor_instances' ? 'editor_instances 1' : '';
            if (cmd === 'scene_content') {
              sent.push([cmd, undefined as unknown as string]);
              return '[]';
            }
            sent.push([args[0], args[1]]);
            return args[0] === 'state' ? (states.shift() ?? 'ready 3') : 'ok';
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        surface.setInstances!('scatter-warm:pine', set());
        surface.setInstances!('scatter:0,0:pine', set(1, 2));
        await vi.advanceTimersByTimeAsync(0);
        surface.setInstances!('scatter:0,0:pine', set(1, 2, 3));
        await vi.advanceTimersByTimeAsync(2_000);

        expect(sent.filter(([op]) => op === 'state')).toHaveLength(3);
        // Both sets of the model went, then came back whole: the live one with its newest copies.
        const retry = sent.slice(sent.findIndex(([op]) => op === 'remove'));
        expect(sent[sent.findIndex(([op]) => op === 'remove') - 1]).toEqual([
          'scene_content',
          undefined,
        ]);
        expect(retry.slice(0, 4)).toEqual([
          ['remove', 'scatter-warm:pine'],
          ['remove', 'scatter:0,0:pine'],
          ['put', 'scatter-warm:pine'],
          ['put', 'scatter:0,0:pine'],
        ]);
        // Ready: no more asking.
        const asked = sent.length;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sent).toHaveLength(asked);
      });

      it('should wait for the model instead of asking on a timer', async () => {
        vi.useFakeTimers();
        const sent: string[][] = [];
        let settle: (reply: string) => void = () => undefined;
        surface.disconnect();
        surface = createBevyToolSurface({
          editorCamera: editorCamera(),
          forward: () => forward,
          modifiers: () => ({ shift: false, ctrl: false, alt: false }),
          engineWindow: engineWindow as unknown as Window,
          channel,
          console: async (cmd, args) => {
            if (args[0] === 'version')
              return cmd === 'editor_instances' ? 'editor_instances 2' : '';
            sent.push([args[0], args[1], args[2]]);
            if (args[0] === 'wait') return new Promise<string>(resolve => (settle = resolve));
            return 'ok';
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(surface.instancing).toBe(true);
        surface.setInstances!('scatter:0,0:pine', set(1, 2));
        await vi.advanceTimersByTimeAsync(2_000);

        expect(sent.filter(([op]) => op === 'state')).toEqual([]);
        expect(sent.filter(([op]) => op === 'wait')).toEqual([
          ['wait', 'scatter:0,0:pine', '10000'],
        ]);
        settle('ready 2');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sent.filter(([op]) => op === 'wait')).toHaveLength(1);
      });
    });

    describe('when the engine lacks the command', () => {
      beforeEach(async () => {
        start('');
        await flush();
      });

      it('should say it cannot, and send nothing', () => {
        surface.setInstances!('pines', set(1));
        expect(surface.instancing).toBe(false);
        expect(calls).toEqual([]);
      });
    });
  });
});
