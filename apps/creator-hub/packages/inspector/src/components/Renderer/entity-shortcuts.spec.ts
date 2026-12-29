import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';

import type * as AnalyticsModule from '../../lib/logic/analytics';
import { Event } from '../../lib/logic/analytics';
import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import type * as BlueprintsModule from '../../lib/sdk/blueprints';
import { areBlueprintsEnabled } from '../../lib/sdk/blueprints';
import type { SdkContextValue } from '../../lib/sdk/context';
import { createOperations } from '../../lib/sdk/operations';
import { ROOT } from '../../lib/sdk/tree';
import {
  copySelectedEntities,
  deleteSelectedEntities,
  duplicateSelectedEntities,
  pasteBeside,
} from './entity-shortcuts';

const mocks = vi.hoisted(() => ({ track: vi.fn() }));

vi.mock('../../lib/logic/analytics', async importActual => ({
  ...(await importActual<typeof AnalyticsModule>()),
  analytics: { track: mocks.track },
}));

vi.mock('../../lib/sdk/blueprints', async importActual => ({
  ...(await importActual<typeof BlueprintsModule>()),
  areBlueprintsEnabled: vi.fn(() => false),
}));

function createSdk(selected: Entity[]) {
  return {
    operations: {
      getSelectedEntities: vi.fn(() => selected),
      removeEntity: vi.fn(),
      removeSelectedEntities: vi.fn(),
      duplicateEntities: vi.fn(() => []),
      dispatch: vi.fn(() => Promise.resolve()),
    },
    components: { Selection: { getOrNull: () => ({ gizmo: 0 }) } },
    renderer: { camera: { setControlEnabled: vi.fn() } },
  } as unknown as SdkContextValue;
}

const openTab = () => {
  const { engine, components } = createEngineContext();
  const operations = createOperations(engine);
  components.Nodes.createOrReplace(ROOT, { value: [{ entity: ROOT, children: [] }] });
  const door = operations.addChild(ROOT, 'Door');
  operations.updateSelectedEntity(door);
  const namesOf = () => [...engine.getEntitiesWith(components.Name)].map(([, { value }]) => value);
  return {
    sdk: {
      engine,
      components,
      operations,
      renderer: { camera: { setControlEnabled: () => {} } },
    } as unknown as SdkContextValue,
    door,
    namesOf,
  };
};

describe('entity shortcuts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.track.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('when the delete shortcut runs with two entities selected', () => {
    let sdk: SdkContextValue;

    beforeEach(() => {
      sdk = createSdk([512 as Entity, 513 as Entity]);
      deleteSelectedEntities(sdk);
    });

    it('should remove every selected entity', () => {
      expect(sdk.operations.removeEntity).toHaveBeenCalledTimes(2);
    });

    it('should track one Delete Entity with the count and the shortcut source', () => {
      expect(mocks.track).toHaveBeenCalledTimes(1);
      expect(mocks.track).toHaveBeenCalledWith(Event.DELETE_ENTITY, {
        entitiesCount: 2,
        source: 'shortcut',
      });
    });
  });

  describe('when what was copied is pasted', () => {
    it('should put it beside the original', () => {
      const { sdk, door, namesOf } = openTab();

      pasteBeside(sdk, copySelectedEntities(sdk).entities);

      expect(namesOf()).toEqual(['Door', 'Door_2']);
      expect(sdk.operations.getSelectedEntities()).not.toContain(door);
    });

    it.each([true, false])('should be ready for another tab with blueprints on: %s', isOn => {
      vi.mocked(areBlueprintsEnabled).mockReturnValue(isOn);

      expect(copySelectedEntities(openTab().sdk).clip !== null).toBe(isOn);
    });
  });

  // An editor tool selects the root while it is open.
  it.each([
    ['Delete', deleteSelectedEntities],
    ['Duplicate', duplicateSelectedEntities],
    [
      'Copy and paste',
      (sdk: SdkContextValue) => pasteBeside(sdk, copySelectedEntities(sdk).entities),
    ],
  ])('should leave the scene as it is on %s with only its root selected', (_, run) => {
    const { sdk, namesOf } = openTab();
    sdk.operations.updateSelectedEntity(ROOT);
    const before = JSON.stringify(sdk.components.Nodes.get(ROOT));

    run(sdk);

    expect(namesOf()).toEqual(['Door']);
    expect(JSON.stringify(sdk.components.Nodes.get(ROOT))).toBe(before);
    expect(sdk.operations.getSelectedEntities()).toEqual([ROOT]);
  });

  describe('when the delete shortcut runs with only the scene root selected', () => {
    beforeEach(() => {
      deleteSelectedEntities(createSdk([ROOT]));
    });

    it('should not track a Delete Entity', () => {
      expect(mocks.track).not.toHaveBeenCalled();
    });
  });

  describe('when the duplicate shortcut runs with three entities selected', () => {
    let sdk: SdkContextValue;

    beforeEach(() => {
      sdk = createSdk([512 as Entity, 513 as Entity, 514 as Entity]);
      duplicateSelectedEntities(sdk);
    });

    it('should duplicate every selected entity', () => {
      expect(sdk.operations.duplicateEntities).toHaveBeenCalledExactlyOnceWith(
        [512, 513, 514],
        0,
        514,
      );
    });

    it('should track one Duplicate Entity with the count and the shortcut source', () => {
      expect(mocks.track).toHaveBeenCalledTimes(1);
      expect(mocks.track).toHaveBeenCalledWith(Event.DUPLICATE_ENTITY, {
        entitiesCount: 3,
        source: 'shortcut',
      });
    });
  });

  describe('when the duplicate shortcut runs with nothing selected', () => {
    beforeEach(() => {
      duplicateSelectedEntities(createSdk([]));
    });

    it('should not track a Duplicate Entity', () => {
      expect(mocks.track).not.toHaveBeenCalled();
    });
  });
});
