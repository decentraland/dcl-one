import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Entity } from '@dcl/ecs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import type { Blueprint } from '../../lib/sdk/blueprints';
import { EMPTY_STATE } from '../../lib/sdk/blueprints';
import { createOperations } from '../../lib/sdk/operations';
import { ROOT } from '../../lib/sdk/tree';
import { createContextValue } from './Blueprints.testing';
import type { BlueprintTabs } from './context';
import { BlueprintsContext } from './context';
import { SelectionBar } from './SelectionBar';

const mocks = vi.hoisted(() => ({ sdk: null as unknown, isRunning: false }));

vi.mock('../../hooks/sdk/useSdk', async () => {
  const { useEffect } = await import('react');
  return {
    useSdk: (onReady?: (sdk: unknown) => void) => {
      useEffect(() => onReady?.(mocks.sdk), []);
      return mocks.sdk;
    },
  };
});
vi.mock('../../lib/logic/config', async importOriginal => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({ experimentalTools: ['dcl.blueprints'] }),
}));
vi.mock('../../hooks/sdk/useSceneSdk', () => ({ useSceneSdk: () => mocks.sdk }));
vi.mock('../../redux/hooks', () => ({ useAppSelector: () => mocks.isRunning }));
vi.mock('./OpenHint', () => ({ OpenHint: () => null }));

/** Two copies of a gate with a handle, and a wall with a brick. */
function setUp() {
  const { engine, components } = createEngineContext();
  const operations = createOperations(engine);
  const add = (name: string, child: string) => {
    const top = operations.addChild(ROOT, name);
    return { top, child: operations.addChild(top, child) };
  };
  const [gate, other] = [add('Gate', 'Handle'), add('Gate_2', 'Handle_2')];
  const wall = add('Wall', 'Brick');
  for (const { top, child } of [gate, other]) {
    components.BlueprintInstance.create(top, {
      blueprint: 'gate',
      revision: '1',
      parts: [
        { part: 512, entity: top },
        { part: 513, entity: child },
      ],
      overrides: [],
    });
  }
  mocks.sdk = { engine, operations, components, events: { on: vi.fn(), off: vi.fn() } };

  const value = {
    ...createContextValue(),
    tabs: { open: vi.fn() } as unknown as BlueprintTabs,
    state: {
      ...EMPTY_STATE,
      isLoaded: true,
      blueprints: new Map([['gate', { id: 'gate', name: 'Gate' } as Blueprint]]),
    },
  };
  const select = (...entities: Entity[]) => {
    entities.forEach((entity, i) => operations.updateSelectedEntity(entity, i > 0));
    render(
      <BlueprintsContext.Provider value={value}>
        <SelectionBar />
      </BlueprintsContext.Provider>,
    );
  };
  return { gate, other, wall, value, select };
}

afterEach(() => {
  cleanup();
  mocks.isRunning = false;
});

describe('the bar of what is selected', () => {
  it('should open the blueprint of a copy where that copy stands, and select all its copies', () => {
    const { gate, value, select } = setUp();
    select(gate.top);

    const bar = within(screen.getByRole('toolbar', { name: 'Selected copy' }));
    fireEvent.click(bar.getByRole('button', { name: 'Open' }));
    fireEvent.click(bar.getByRole('button', { name: 'Select all 2' }));

    expect(value.tabs.open).toHaveBeenCalledWith('gate', gate.top);
    expect(value.actions.selectAll).toHaveBeenCalledWith('gate');
  });

  it('should offer to make a blueprint of a group', () => {
    const { wall, value, select } = setUp();
    select(wall.top);

    fireEvent.click(screen.getByRole('button', { name: 'Create blueprint' }));

    expect(value.startCreating).toHaveBeenCalledWith([wall.top]);
  });

  it('should count the entities when several are selected', () => {
    const { wall, gate, select } = setUp();
    select(wall.top, gate.top);

    expect(screen.getByRole('toolbar', { name: 'Selected entities' }).textContent).toContain(
      '2 entities',
    );
  });

  it('should stay away from a part, an entity on its own and a scene that runs', () => {
    const { wall, gate, other, select } = setUp();
    select(wall.child);
    expect(screen.queryByRole('toolbar')).toBeNull();
    cleanup();

    select(other.child);
    expect(screen.queryByRole('toolbar')).toBeNull();
    cleanup();

    mocks.isRunning = true;
    select(gate.top);
    expect(screen.queryByRole('toolbar')).toBeNull();
  });
});
