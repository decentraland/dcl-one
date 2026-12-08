import { EDITOR_BUS_CHANNEL } from '@dcl/inspector-bevy-protocol';
import type {
  AgentToPage,
  BusEnvelope,
  BusVec3,
  CameraMode,
  FlyInput,
  PageToScene,
} from '@dcl/inspector-bevy-protocol';

/**
 * Editor-camera bridge: posts the chosen camera mode (native avatar ⇄ editor
 * fly-camera) to the agent, which enacts it in the engine (VirtualCamera takeover
 * + avatar-input disable). Mostly one-way (the agent owns the camera; the
 * inspector expresses intent), plus one reverse stream: the agent reports the
 * fly-camera's live pose (`camera-pose`) so the minimap can track it — delivered
 * to `onPose`.
 */

interface Channel {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface CameraBridgeOptions {
  onPose?: (pose: { position: BusVec3; target: BusVec3 }) => void;
  /**
   * Called when the agent signals `editor-ready` (booted + listening). Used to send
   * the initial camera mode: the agent boots in avatar (to avoid the free-on-boot
   * WASD race) and the host switches it to the default (free) once ready. Also
   * fires after an engine reboot, which restarts the agent.
   */
  onReady?: () => void;
  channel?: Channel;
}

export interface CameraBridge {
  setMode(mode: CameraMode): void;
  focus(position: { x: number; y: number; z: number }): void;
  reset(position: { x: number; y: number; z: number }): void;
  zoom(delta: number): void;
  /**
   * Forward the fly-camera movement keys held on the host. The host swallows them
   * on the engine window while the free camera is active (so they can't also walk
   * the avatar) and the agent's fly camera reads this instead.
   */
  setFlyInput(input: FlyInput): void;
  /** Show or hide the player's avatar in the viewport (the agent enacts it with a
   * HIDE_AVATARS modifier area). Hidden while editing a frozen scene with the free
   * camera; shown on Play or in the player camera. */
  setAvatarVisible(visible: boolean): void;
  /** Enable/disable viewport editing (pick + gizmo grab) in the agent — the
   * "Interact" toggle. Disabled lets clicks reach the running scene (#1458). */
  setEditingEnabled(enabled: boolean): void;
  disconnect(): void;
}

export function createCameraBridge(options: CameraBridgeOptions = {}): CameraBridge {
  const channel =
    options.channel ?? (new BroadcastChannel(EDITOR_BUS_CHANNEL) as unknown as Channel);

  const post = (msg: PageToScene): void => {
    const envelope: BusEnvelope = { to: 'scene', msg };
    channel.postMessage(envelope);
  };

  if (options.onPose || options.onReady) {
    channel.onmessage = ({ data }: { data: unknown }) => {
      if (!data || typeof data !== 'object') return;
      const env = data as Partial<BusEnvelope>;
      if (env.to !== 'page' || !env.msg || typeof env.msg !== 'object') return;
      const msg = env.msg as AgentToPage;
      if (msg.kind === 'camera-pose')
        options.onPose?.({ position: msg.position, target: msg.target });
      else if (msg.kind === 'editor-ready') options.onReady?.();
    };
  }

  return {
    setMode: (mode: CameraMode) => post({ kind: 'set-camera', mode }),
    focus: position => post({ kind: 'focus-camera', position }),
    reset: position => post({ kind: 'reset-camera', position }),
    zoom: (delta: number) => post({ kind: 'zoom-camera', delta }),
    setFlyInput: (input: FlyInput) => post({ kind: 'set-fly-input', ...input }),
    setAvatarVisible: (visible: boolean) => post({ kind: 'set-avatar-visible', visible }),
    setEditingEnabled: (enabled: boolean) => post({ kind: 'set-editing-enabled', enabled }),
    disconnect: () => {
      channel.onmessage = null;
      channel.close();
    },
  };
}
