import { Vector3 as DclVector3 } from '@dcl/ecs-math';
import type { Vector3 } from '@dcl/ecs-math';

import { EDITOR_BUS_CHANNEL } from '@dcl/inspector-bevy-protocol';
import type { BusEnvelope, BusVec3, PageToScene } from '@dcl/inspector-bevy-protocol';

/** Drag-drop placement: resolves the ground point under a dropped asset. The raycast lives in the editor-agent scene, so this posts query-drop-point over the same-origin BroadcastChannel and awaits the reply. */

interface Channel {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface DropPointBridgeOptions {
  channel?: Channel;
  /** How long to wait for the agent's reply before resolving null. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 1000;

export interface DropPointBridge {
  /** Asks the agent for the ground point under a viewport position. ndc is the drop point (x, y in [-1, 1], y up), used because the engine's own pointer is stale during an HTML5 drag. Omit to use the engine's pointer. */
  query(ndc?: { x: number; y: number }): Promise<Vector3 | null>;
  disconnect(): void;
}

export function createDropPointBridge(options: DropPointBridgeOptions = {}): DropPointBridge {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const channel =
    options.channel ?? (new BroadcastChannel(EDITOR_BUS_CHANNEL) as unknown as Channel);

  const pending = new Map<number, (point: Vector3 | null) => void>();
  let nextId = 1;

  channel.onmessage = ({ data }: { data: unknown }) => {
    if (!data || typeof data !== 'object') return;
    const env = data as Partial<BusEnvelope>;
    if (env.to !== 'page' || !env.msg || typeof env.msg !== 'object') return;
    const msg = env.msg as { kind?: unknown; id?: unknown; position?: BusVec3 | null };
    if (msg.kind !== 'drop-point' || typeof msg.id !== 'number') return;
    const resolve = pending.get(msg.id);
    if (!resolve) return;
    pending.delete(msg.id);
    const p = msg.position;
    resolve(p ? DclVector3.create(p.x, p.y, p.z) : null);
  };

  const query = (ndc?: { x: number; y: number }): Promise<Vector3 | null> => {
    const id = nextId++;
    const msg: PageToScene = { kind: 'query-drop-point', id, ...(ndc ? { ndc } : {}) };
    const envelope: BusEnvelope = { to: 'scene', msg };
    return new Promise<Vector3 | null>(resolve => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) resolve(null);
      }, timeoutMs);
      pending.set(id, point => {
        clearTimeout(timer);
        resolve(point);
      });
      channel.postMessage(envelope);
    });
  };

  const disconnect = () => {
    channel.onmessage = null;
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
    channel.close();
  };

  return { query, disconnect };
}
