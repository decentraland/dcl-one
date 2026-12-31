import { initComponents } from '@dcl/asset-packs';
import type { Entity } from '@dcl/ecs';
import { act, cleanup, render, screen } from '@testing-library/react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BevyRenderer } from '../../lib/renderer/bevy/BevyRenderer';
import type { SdkContextValue } from '../../lib/sdk/context';
import { createEnumEntityId } from '../../lib/sdk/enum-entity';
import { createInspectorEngine } from '../../lib/sdk/inspector-engine';
import { createLevelSession } from '../../lib/sdk/levels';
import { createOperations } from '../../lib/sdk/operations';
import { ROOT } from '../../lib/sdk/tree';
import { store } from '../../redux/store';
import { EntityInspector } from '../EntityInspector';
import { SdkContext } from '../SdkProvider';
import { LevelPreview, LevelsTab, SelectionBar } from '.';
import { LevelsContext } from './context';
import { createContextValue } from './Levels.testing';

vi.mock('../../lib/sdk/levels/switch', async original => ({
  ...(await original<object>()),
  areLevelsEnabled: () => true,
}));

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 150)));

const dataLayer = {
  getFilesSizes: async () => ({ files: [] }),
  getFilesList: async () => ({ files: [] }),
  importAsset: async () => ({}),
};

/** A write is an edit that nobody made, and most of them restart a running scene. */
describe('when a copy of a level is selected', () => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let operations: ReturnType<typeof createOperations>;
  let session: ReturnType<typeof createLevelSession>;
  let renderer: BevyRenderer;
  let top: Entity;
  let part: Entity;

  beforeEach(async () => {
    inspector = createInspectorEngine();
    const { engine, components } = inspector;
    initComponents(engine as never);
    operations = createOperations(engine);
    renderer = new BevyRenderer();
    vi.spyOn(renderer, 'getEntityAnimations').mockResolvedValue([{ name: 'Idle' }]);
    components.Nodes.createOrReplace(ROOT, { value: [{ entity: ROOT, children: [] }] });
    session = createLevelSession({ engine, operations }, dataLayer as never);
    // Each of these used to get something as soon as it was selected.
    const platform = operations.addChild(ROOT, 'Platform');
    part = operations.addChild(platform, 'Fox');
    const start = { x: 0, y: 0, z: 0 };
    components.Config.create(platform, {
      componentName: 'Vertical Platform',
      fields: [{ name: 'Tween', type: 'core::Tween' }],
    } as never);
    components.Tween.create(platform, {
      duration: 1,
      easingFunction: 0,
      mode: { $case: 'move', move: { start, end: { x: 0, y: 4, z: 0 } } },
    });
    components.GltfContainer.create(part, { src: 'fox.glb' });
    components.SyncComponents.create(part, { componentIds: [] });
    await operations.dispatch();
    const first = await session.create([platform], 'Lift');
    top = session.place(components.LevelInstance.get(first).level, { x: 4, y: 1, z: 4 });
    await operations.dispatch();
    part = components.LevelInstance.get(top).parts[1].entity as Entity;
    components.GltfContainer.getMutable(part).src = 'wolf.glb';
    await operations.dispatch();
  });

  afterEach(() => {
    cleanup();
    session.dispose();
    renderer.dispose();
    inspector.dispose();
  });

  it.each([
    ['its top', () => top],
    ['a part that was changed', () => part],
  ])('should write nothing for %s', async (_, getEntity) => {
    const { engine, events } = inspector;
    operations.updateSelectedEntity(getEntity());
    await engine.update(1);
    const written: (string | undefined)[] = [];
    events.on('change', ({ component }) => written.push(component?.componentName));
    const sdk = { ...inspector, operations, renderer, enumEntity: createEnumEntityId(engine) };
    const levels = { ...createContextValue(), session, state: session.getState() };
    render(
      <Provider store={store}>
        <DndProvider backend={HTML5Backend}>
          <SdkContext.Provider value={{ sdk: sdk as unknown as SdkContextValue } as never}>
            <LevelsContext.Provider value={levels}>
              <EntityInspector />
              <SelectionBar />
              <LevelsTab />
              <LevelPreview />
            </LevelsContext.Provider>
          </SdkContext.Provider>
        </DndProvider>
      </Provider>,
    );
    await settle();
    await settle();
    await engine.update(1);
    expect(screen.getByRole('region', { name: 'Level' })).toBeTruthy();
    expect(written).toEqual([]);
  });
});
