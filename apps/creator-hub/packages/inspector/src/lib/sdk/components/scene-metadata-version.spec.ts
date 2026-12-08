import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Entity } from '@dcl/ecs';

import { BevySceneContext } from '../../renderer/bevy/BevySceneContext';
import {
  createActiveSceneComponentProxy,
  resolveActiveSceneComponent,
} from './scene-metadata-version';

describe('SceneMetadata version negotiation', () => {
  let ctx: BevySceneContext;
  const root = () => ctx.engine.RootEntity;

  beforeEach(() => {
    ctx = new BevySceneContext();
  });
  afterEach(() => {
    ctx.dispose();
  });

  const v4 = () =>
    ctx.engine.getComponent('inspector::SceneMetadata-v4') as ReturnType<
      typeof ctx.engine.getComponent
    > & {
      createOrReplace: (e: Entity, v: unknown) => void;
      getOrNull: (e: Entity) => { spawnPoints?: unknown[] } | null;
      componentId: number;
    };

  it('resolveActiveSceneComponent picks the version that has data (the host version)', () => {
    v4().createOrReplace(root(), {
      name: 's',
      layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
      spawnPoints: [],
    });
    const active = resolveActiveSceneComponent(ctx.engine) as unknown as { componentName: string };
    expect(active.componentName).toBe('inspector::SceneMetadata-v4');
  });

  it('falls back to the latest version when nothing has data yet', () => {
    const active = resolveActiveSceneComponent(ctx.engine) as unknown as { componentName: string };
    expect(active.componentName.startsWith('inspector::SceneMetadata')).toBe(true);
  });

  it('the Scene proxy reads the host version, so spawn points round-trip', () => {
    const proxy = createActiveSceneComponentProxy(ctx.engine) as unknown as {
      getOrNull: (e: Entity) => { spawnPoints?: unknown[] } | null;
      componentId: number;
    };
    v4().createOrReplace(root(), {
      name: 's',
      layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
      spawnPoints: [
        {
          name: 'SpawnArea1',
          default: true,
          position: {
            x: { $case: 'range', value: [0, 3] },
            y: { $case: 'range', value: [0, 0] },
            z: { $case: 'range', value: [0, 3] },
          },
        },
      ],
    });
    expect(proxy.getOrNull(root())?.spawnPoints).toHaveLength(1);
    expect(proxy.componentId).toBe(v4().componentId);
  });

  it('the Scene proxy WRITES the host version, so the write persists to it', () => {
    v4().createOrReplace(root(), {
      name: 's',
      layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
      spawnPoints: [],
    });
    const proxy = createActiveSceneComponentProxy(ctx.engine) as unknown as {
      createOrReplace: (e: Entity, v: unknown) => void;
    };
    proxy.createOrReplace(root(), {
      name: 's',
      layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
      spawnPoints: [
        {
          name: 'SpawnArea1',
          default: true,
          position: {
            x: { $case: 'single', value: 8 },
            y: { $case: 'single', value: 0 },
            z: { $case: 'single', value: 8 },
          },
        },
      ],
    });
    expect(v4().getOrNull(root())?.spawnPoints).toHaveLength(1);
  });
});
