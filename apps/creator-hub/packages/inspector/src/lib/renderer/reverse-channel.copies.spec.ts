import type { Entity } from '@dcl/ecs';

import { createEngineContext } from '../data-layer/host/utils/engine';
import { createOperations } from '../sdk/operations';
import { ROOT } from '../sdk/tree';
import { createEmitter } from '../utils/emitter';
import { connectReverseChannel } from './reverse-channel';
import type { PickModifiers, RendererEvents } from './types';

const mocks = vi.hoisted(() => ({ isEnabled: true }));
vi.mock('../logic/config', async importOriginal => {
  const { getConfig, ...rest } = await importOriginal<typeof import('../logic/config')>();
  return {
    ...rest,
    getConfig: () => ({
      ...getConfig(),
      experimentalTools: mocks.isEnabled ? ['dcl.blueprints'] : [],
    }),
  };
});

/** A copy of a door with a handle, and a rock, with a renderer that can be clicked. */
function setUp() {
  const { engine, components } = createEngineContext();
  const operations = createOperations(engine);
  const door = operations.addChild(ROOT, 'Door');
  const handle = operations.addChild(door, 'Handle');
  const rock = operations.addChild(ROOT, 'Rock');
  components.BlueprintInstance.create(door, {
    blueprint: 'door',
    revision: '1',
    parts: [
      { part: 512, entity: door },
      { part: 513, entity: handle },
    ],
    overrides: [],
  });
  const events = createEmitter<RendererEvents>();
  const opened: Entity[] = [];
  events.on('openCopy', ({ entity }) => opened.push(entity));
  const disconnect = connectReverseChannel({
    engine,
    operations,
    editorComponents: components,
    Transform: components.Transform,
    rendererEvents: events,
  } as never);
  const click = (entity: Entity, modifiers: Partial<PickModifiers> = {}) =>
    events.emit('pick', {
      target: { kind: 'entity', entity },
      modifiers: { multi: false, ...modifiers },
    });
  return { events, operations, door, handle, rock, opened, click, disconnect };
}

describe('clicking a copy of a blueprint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.isEnabled = true;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should select all of it, and with Alt the part', () => {
    const { click, operations, door, handle } = setUp();
    click(handle);
    expect(operations.getSelectedEntities()).toEqual([door]);
    click(handle, { alt: true });
    expect(operations.getSelectedEntities()).toEqual([handle]);
  });

  it('should select the part while blueprints are off', () => {
    mocks.isEnabled = false;
    const { click, operations, handle } = setUp();
    click(handle);
    expect(operations.getSelectedEntities()).toEqual([handle]);
  });

  it('should take whole copies into an area, once each', () => {
    const { events, operations, door, handle, rock } = setUp();
    events.emit('areaSelect', { entities: [door, handle, rock], mode: 'replace' });
    expect(operations.getSelectedEntities().sort()).toEqual([door, rock].sort());
  });

  it.each(['after', 'before'])(
    'should open it on a double click that is reported %s what it hit',
    order => {
      const { events, click, opened, door, handle } = setUp();
      click(handle);
      vi.advanceTimersByTime(150);
      if (order === 'before') events.emit('doubleClick', undefined);
      click(handle);
      if (order === 'after') events.emit('doubleClick', undefined);
      expect(opened).toEqual([door]);
    },
  );

  it('should open nothing on a double click next to it, or with Alt', () => {
    const { events, click, opened, handle, rock } = setUp();
    click(handle);
    click(rock);
    events.emit('doubleClick', undefined);
    vi.advanceTimersByTime(2000);
    click(handle, { alt: true });
    events.emit('doubleClick', undefined);
    expect(opened).toEqual([]);
  });
});
