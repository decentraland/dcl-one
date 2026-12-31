import { initComponents } from '@dcl/asset-packs';
import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BevyRenderer } from '../../lib/renderer/bevy/BevyRenderer';
import type { SdkContextValue } from '../../lib/sdk/context';
import { createEnumEntityId } from '../../lib/sdk/enum-entity';
import { createInspectorEngine } from '../../lib/sdk/inspector-engine';
import { createOperations } from '../../lib/sdk/operations';
import { store } from '../../redux/store';
import { SdkContext } from '../SdkProvider';
import EntityInspector from './EntityInspector';

type Components = ReturnType<typeof createInspectorEngine>['components'];

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));

const getNames = () => {
  const inspector = createInspectorEngine();
  inspector.dispose();
  return (Object.keys(inspector.components) as (keyof Components)[]).filter(
    name => name !== 'Selection' && name !== 'Nodes',
  );
};

/** A write on selection is an edit nobody made, and most of them restart a running scene. */
describe('when an item is selected', () => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let operations: ReturnType<typeof createOperations>;
  let renderer: BevyRenderer;

  beforeEach(() => {
    inspector = createInspectorEngine();
    initComponents(inspector.engine as never);
    operations = createOperations(inspector.engine);
    renderer = new BevyRenderer();
    vi.spyOn(renderer, 'getEntityAnimations').mockResolvedValue([{ name: 'a' }, { name: 'b' }]);
  });

  afterEach(() => {
    cleanup();
    renderer.dispose();
    inspector.dispose();
  });

  /** What selecting the entities writes, both at once and with the next edit. */
  const select = async (entities: Entity[]) => {
    const { engine, events } = inspector;
    await engine.update(1);
    entities.forEach((entity, index) => operations.updateSelectedEntity(entity, index > 0));
    await engine.update(1);
    const written: (string | undefined)[] = [];
    events.on('change', ({ component }) => written.push(component?.componentName));
    const sdk = { ...inspector, operations, renderer, enumEntity: createEnumEntityId(engine) };
    const { container } = render(
      <Provider store={store}>
        <DndProvider backend={HTML5Backend}>
          <SdkContext.Provider value={{ sdk: sdk as unknown as SdkContextValue } as never}>
            <EntityInspector />
          </SdkContext.Provider>
        </DndProvider>
      </Provider>,
    );
    await settle();
    await settle();
    await engine.update(1);
    expect(container.textContent).not.toBe('');
    return written;
  };

  const addItem = (name: keyof Components) => {
    const { components, engine } = inspector;
    const entity = engine.addEntity();
    components.Transform.create(entity);
    components.GltfContainer.create(entity, { src: 'fox.glb' });
    const component = components[name] as ComponentDefinition<unknown> & Components['Tags'];
    if (!component.has(entity)) operations.addComponent(entity, component.componentId);
    return entity;
  };

  it.each(getNames())('should write nothing for one with %s', async name => {
    expect(await select([addItem(name)])).toEqual([]);
  });

  it.each(getNames())('should write nothing for two with %s', async name => {
    expect(await select([addItem(name), addItem(name)])).toEqual([]);
  });

  it.each([
    ['the scene', 0],
    ['the player', 1],
    ['the camera', 2],
  ])('should write nothing for %s', async (_name, entity) => {
    const { Scene, Transform } = inspector.components;
    const range = (...value: number[]) => ({ $case: 'range' as const, value });
    Scene.createOrReplace(
      0 as Entity,
      {
        layout: { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
        spawnPoints: [
          {
            name: 'Spawn',
            default: true,
            position: { x: range(1.234567, 3.3333), y: range(0), z: range(1, 2) },
            cameraTarget: { x: 1.23456, y: 1, z: 2 },
          },
        ],
      } as never,
    );
    if (entity !== 0) Transform.create(entity as Entity);
    expect(await select([entity as Entity])).toEqual([]);
  });

  it('should add the scale setting with the first click on it', async () => {
    const entity = addItem('Transform');
    await select([entity]);
    const { TransformConfig } = inspector.components;
    expect(TransformConfig.has(entity)).toBe(false);

    fireEvent.click(screen.getByLabelText('Scale proportionally'));
    await settle();

    expect(TransformConfig.get(entity).porportionalScaling).toBe(true);
    expect(screen.getByLabelText('Scale proportionally').getAttribute('aria-pressed')).toBe('true');
  });
});
