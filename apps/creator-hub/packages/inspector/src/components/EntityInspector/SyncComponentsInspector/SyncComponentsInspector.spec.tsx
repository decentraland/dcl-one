import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Entity } from '@dcl/ecs';
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SdkContextValue } from '../../../lib/sdk/context';
import { createInspectorEngine } from '../../../lib/sdk/inspector-engine';
import { createOperations } from '../../../lib/sdk/operations';
import { SdkContext } from '../../SdkProvider';
import SyncComponentsInspector from './SyncComponentsInspector';

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));

describe('when a Multiplayer item without a NetworkEntity is shown', () => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let entity: Entity;
  let onChange: Mock<() => void>;

  beforeEach(async () => {
    inspector = createInspectorEngine();
    const { engine, components, events } = inspector;
    entity = engine.addEntity();
    components.Transform.create(entity);
    components.SyncComponents.create(entity, { componentIds: [] });
    await engine.update(1);
    onChange = vi.fn<() => void>();
    events.on('change', onChange);
    const sdk = { ...inspector, operations: createOperations(engine) };
    render(
      <SdkContext.Provider value={{ sdk: sdk as unknown as SdkContextValue } as never}>
        <SyncComponentsInspector entity={entity} />
      </SdkContext.Provider>,
    );
    await settle();
  });

  afterEach(() => {
    cleanup();
    inspector.dispose();
  });

  it('should change nothing in the scene', () => {
    expect(onChange).not.toHaveBeenCalled();
    expect(inspector.components.NetworkEntity.has(entity)).toBe(false);
  });

  it('should add the NetworkEntity with the next edit of what is synced', async () => {
    const { NetworkEntity, SyncComponents, Transform } = inspector.components;
    fireEvent.click(screen.getByLabelText('Transform'));
    await settle();

    expect(SyncComponents.get(entity).componentIds).toEqual([Transform.componentId]);
    expect(NetworkEntity.get(entity)).toMatchObject({ networkId: 0 });
  });

  it('should add the NetworkEntity with values that are pasted', async () => {
    const { NetworkEntity, SyncComponents, Transform } = inspector.components;
    const value = { componentIds: [Transform.componentId] };
    const text = JSON.stringify({ __dclComponent: SyncComponents.componentName, value });
    vi.stubGlobal('navigator', { clipboard: { readText: async () => text } });
    fireEvent.click(screen.getByLabelText('More options'));
    fireEvent.click(screen.getByText('Paste Values'));
    await settle();
    vi.unstubAllGlobals();

    expect(SyncComponents.get(entity)).toEqual(value);
    expect(NetworkEntity.get(entity)).toMatchObject({ networkId: 0 });
  });
});
