import type { Entity } from '@dcl/ecs';

import { EDITOR_BUS_CHANNEL } from '@dcl/inspector-bevy-protocol';
import type { AgentToPage, BusEnvelope, PageToScene } from '@dcl/inspector-bevy-protocol';
import { resolveActiveSceneComponent } from '../../sdk/components/scene-metadata-version';
import { VERSIONS_REGISTRY } from '../../sdk/components/versioning/registry';
import type { BevySceneContext } from './BevySceneContext';

/**
 * Tells the Bevy editor agent the scene's base parcel. Scene-local positions are
 * relative to it, but the engine's scene info lists only the parcels, so the agent
 * would otherwise offset everything from the south-west corner.
 */

type Coords = { x: number; y: number };

interface LayoutSceneComponent {
  getOrNull(entity: Entity): { layout?: { base?: Coords } } | null;
}

interface Channel {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface SceneBaseBridgeOptions {
  context: Pick<BevySceneContext, 'onChange' | 'engine'>;
  channel?: Channel;
}

export function toSceneBase(value: { layout?: { base?: Coords } } | null): Coords | null {
  const base = value?.layout?.base;
  if (!base || !Number.isFinite(base.x) || !Number.isFinite(base.y)) return null;
  return { x: base.x, y: base.y };
}

export function createSceneBaseBridge(options: SceneBaseBridgeOptions): () => void {
  const { context } = options;
  const channel = options.channel ?? (new BroadcastChannel(EDITOR_BUS_CHANNEL) as Channel);
  const RootEntity = context.engine.RootEntity;
  const activeScene = () =>
    resolveActiveSceneComponent(context.engine) as unknown as LayoutSceneComponent;
  const sceneComponentIds = new Set(
    (VERSIONS_REGISTRY['inspector::SceneMetadata'] ?? [])
      .map(v => context.engine.getComponentOrNull(v.versionName)?.componentId)
      .filter((id): id is number => id !== undefined),
  );

  let lastPosted: string | undefined;

  const post = (force = false) => {
    const base = toSceneBase(activeScene().getOrNull(RootEntity));
    if (!base) return;
    const msg: PageToScene = { kind: 'set-scene-base', base };
    const serialized = JSON.stringify(msg);
    if (!force && serialized === lastPosted) return;
    lastPosted = serialized;
    const envelope: BusEnvelope = { to: 'scene', msg };
    channel.postMessage(envelope);
  };

  const off = context.onChange((_entity, _op, component) => {
    if (!component || !sceneComponentIds.has(component.componentId)) return;
    post();
  });

  channel.onmessage = ({ data }: { data: unknown }) => {
    if (!data || typeof data !== 'object') return;
    const env = data as Partial<BusEnvelope>;
    if (env.to !== 'page' || !env.msg || typeof env.msg !== 'object') return;
    if ((env.msg as AgentToPage).kind === 'editor-ready') post(true);
  };

  post();

  return () => {
    channel.onmessage = null;
    off();
    channel.close();
  };
}
