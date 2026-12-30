import type { ComponentType } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { type Entity, TweenLoop } from '@dcl/ecs';
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SdkContextValue } from '../../../lib/sdk/context';
import { createInspectorEngine } from '../../../lib/sdk/inspector-engine';
import { createOperations } from '../../../lib/sdk/operations';
import { SdkContext } from '../../SdkProvider';
import { TweenView } from '../SmartItemBasicView/v1/TweenView';
import TweenInspector from './TweenInspector';

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));

describe.each<[string, ComponentType<{ entity: Entity }>]>([
  ['TweenInspector', TweenInspector],
  ['TweenView', TweenView],
])('when an item with a Tween and no TweenSequence is shown in the %s', (_name, Panel) => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let entity: Entity;
  let onChange: Mock<() => void>;

  beforeEach(async () => {
    inspector = createInspectorEngine();
    const { engine, components, events } = inspector;
    entity = engine.addEntity();
    const start = { x: 1, y: 0, z: 1 };
    components.Transform.create(entity, { position: start });
    components.Config.create(entity, { componentName: 'Vertical Platform', fields: [] } as never);
    components.Actions.create(entity, { id: 1, value: [] });
    components.Tween.create(entity, {
      duration: 1000,
      easingFunction: 0,
      mode: { $case: 'move', move: { start, end: { x: 1, y: 5, z: 1 } } },
    });
    await engine.update(1);
    onChange = vi.fn<() => void>();
    events.on('change', onChange);
    const sdk = { ...inspector, operations: createOperations(engine) };
    render(
      <SdkContext.Provider value={{ sdk: sdk as unknown as SdkContextValue } as never}>
        <Panel entity={entity} />
      </SdkContext.Provider>,
    );
    await settle();
  });

  afterEach(() => {
    cleanup();
    inspector.dispose();
  });

  it('should show Loop off and change nothing in the scene', () => {
    expect(screen.getByLabelText<HTMLInputElement>('Loop').checked).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(inspector.components.TweenSequence.has(entity)).toBe(false);
  });

  it('should make the item loop once Loop is ticked', async () => {
    fireEvent.click(screen.getByLabelText('Loop'));
    await settle();

    expect(inspector.components.TweenSequence.get(entity).loop).toBe(TweenLoop.TL_YOYO);
    expect(screen.getByLabelText<HTMLInputElement>('Loop').checked).toBe(true);
    // One edit, which one undo takes back.
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('should make the item stop looping once Loop is unticked', async () => {
    fireEvent.click(screen.getByLabelText('Loop'));
    await settle();
    fireEvent.click(screen.getByLabelText('Loop'));
    await settle();

    // The SDK loops at any value, TL_RESTART (0) included.
    expect(inspector.components.TweenSequence.get(entity).loop).toBeUndefined();
    expect(screen.getByLabelText<HTMLInputElement>('Loop').checked).toBe(false);
  });
});

describe('when a platform that was moved by an older editor is shown', () => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let entity: Entity;
  let onChange: Mock<() => void>;

  beforeEach(async () => {
    inspector = createInspectorEngine();
    const { engine, components, events } = inspector;
    entity = engine.addEntity();
    components.Transform.create(entity, { position: { x: 8, y: 2, z: 8 } });
    components.Config.create(entity, { componentName: 'Vertical Platform', fields: [] } as never);
    components.Actions.create(entity, { id: 1, value: [] });
    components.Tween.create(entity, {
      duration: 1000,
      easingFunction: 0,
      mode: { $case: 'move', move: { start: { x: 1, y: 0, z: 1 }, end: { x: 1, y: 5, z: 1 } } },
    });
    await engine.update(1);
    onChange = vi.fn<() => void>();
    events.on('change', onChange);
    const sdk = { ...inspector, operations: createOperations(engine) };
    render(
      <SdkContext.Provider value={{ sdk: sdk as unknown as SdkContextValue } as never}>
        <TweenView entity={entity} />
      </SdkContext.Provider>,
    );
    await settle();
  });

  afterEach(() => {
    cleanup();
    inspector.dispose();
  });

  it('should show its height and change nothing in the scene', () => {
    expect(screen.getAllByDisplayValue('5')).not.toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('should move from where it stands after any edit', async () => {
    fireEvent.click(screen.getByLabelText('Auto Start'));
    await settle();
    expect(inspector.components.Tween.get(entity)).toMatchObject({
      playing: true,
      mode: { move: { start: { x: 8, y: 2, z: 8 }, end: { x: 8, y: 7, z: 8 } } },
    });
  });
});
