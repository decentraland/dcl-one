import { createCameraBridge } from './camera-bridge';

/**
 * The camera bridge posts camera intent (mode/focus/reset) to the agent and, when
 * an `onPose` handler is given, receives the agent's live `camera-pose` stream
 * (scene-local) for the minimap. Driven with a fake channel.
 */
describe('createCameraBridge', () => {
  let posted: any[];
  let onmessage: ((ev: { data: unknown }) => void) | null;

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

  const deliver = (msg: unknown) => onmessage?.({ data: { to: 'page', msg } });

  beforeEach(() => {
    posted = [];
    onmessage = null;
  });

  describe('posting intent', () => {
    it('should post set-camera / focus-camera / reset-camera to the scene', () => {
      const bridge = createCameraBridge({ channel });
      bridge.setMode('free');
      bridge.focus({ x: 1, y: 2, z: 3 });
      bridge.reset({ x: 8, y: 0, z: 8 });
      expect(posted).toEqual([
        { to: 'scene', msg: { kind: 'set-camera', mode: 'free' } },
        { to: 'scene', msg: { kind: 'focus-camera', position: { x: 1, y: 2, z: 3 } } },
        { to: 'scene', msg: { kind: 'reset-camera', position: { x: 8, y: 0, z: 8 } } },
      ]);
      bridge.disconnect();
    });

    it('should tell the scene whether an open blueprint is shown, and on what', () => {
      const bridge = createCameraBridge({ channel });
      bridge.setStageShown(true);
      bridge.setStageShown(true, '#35424f');
      expect(posted).toEqual([
        { to: 'scene', msg: { kind: 'set-stage', shown: true } },
        { to: 'scene', msg: { kind: 'set-stage', shown: true, backdrop: '#35424f' } },
      ]);
      bridge.disconnect();
    });

    it('should post the held fly keys and the avatar visibility to the scene', () => {
      const bridge = createCameraBridge({ channel });
      const input = {
        forward: true,
        backward: false,
        left: false,
        right: true,
        up: false,
        down: false,
      };
      bridge.setFlyInput(input);
      bridge.setAvatarVisible(false);
      expect(posted).toEqual([
        { to: 'scene', msg: { kind: 'set-fly-input', ...input } },
        { to: 'scene', msg: { kind: 'set-avatar-visible', visible: false } },
      ]);
      bridge.disconnect();
    });
  });

  describe('the camera-pose stream', () => {
    it('should deliver agent camera-pose messages to onPose', () => {
      const poses: any[] = [];
      const bridge = createCameraBridge({ channel, onPose: p => poses.push(p) });

      deliver({
        kind: 'camera-pose',
        position: { x: 5, y: 3, z: 5 },
        target: { x: 6, y: 3, z: 5 },
      });
      expect(poses).toEqual([{ position: { x: 5, y: 3, z: 5 }, target: { x: 6, y: 3, z: 5 } }]);
      bridge.disconnect();
    });

    it('should ignore non-pose page messages', () => {
      const poses: any[] = [];
      const bridge = createCameraBridge({ channel, onPose: p => poses.push(p) });
      deliver({ kind: 'drop-point', id: 1, position: null });
      expect(poses).toEqual([]);
      bridge.disconnect();
    });

    it('should stop listening after disconnect', () => {
      const bridge = createCameraBridge({ channel, onPose: () => {} });
      bridge.disconnect();
      expect(onmessage).toBeNull();
    });
  });

  describe('when waiting for what was asked to be drawn', () => {
    it('should wait for the answer to its own question', async () => {
      const bridge = createCameraBridge({ channel });
      const answered: string[] = [];
      const first = bridge.whenDrawn().then(() => answered.push('first'));
      const second = bridge.whenDrawn().then(() => answered.push('second'));
      const [{ id: idOfFirst }, { id: idOfSecond }] = posted.map(({ msg }) => msg);

      deliver({ kind: 'drawn', id: idOfSecond });
      await second;
      expect(answered).toEqual(['second']);

      deliver({ kind: 'drawn', id: idOfFirst });
      await first;
      expect(answered).toEqual(['second', 'first']);
      bridge.disconnect();
    });
  });

  describe('the editor-ready signal', () => {
    it('should invoke onReady when the agent signals editor-ready', () => {
      let ready = 0;
      const bridge = createCameraBridge({ channel, onReady: () => (ready += 1) });
      deliver({ kind: 'editor-ready' });
      expect(ready).toBe(1);
      bridge.disconnect();
    });

    it('should listen for editor-ready even without an onPose handler', () => {
      const bridge = createCameraBridge({ channel, onReady: () => {} });
      expect(onmessage).not.toBeNull();
      bridge.disconnect();
    });
  });
});
