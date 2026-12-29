import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';

import type * as AnalyticsModule from '../../lib/logic/analytics';
import { Event } from '../../lib/logic/analytics';
import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import type { SdkContextValue } from '../../lib/sdk/context';
import { createOperations } from '../../lib/sdk/operations';
import { ROOT } from '../../lib/sdk/tree';
import {
  deleteSelectedEntities,
  duplicateSelectedEntities,
  pasteEntities,
} from './entity-shortcuts';

const mocks = vi.hoisted(() => ({ track: vi.fn() }));

vi.mock('../../lib/logic/analytics', async importActual => ({
  ...(await importActual<typeof AnalyticsModule>()),
  analytics: { track: mocks.track },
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
    const openTab = () => {
      const { engine, components } = createEngineContext();
      const operations = createOperations(engine);
      components.Nodes.createOrReplace(ROOT, { value: [{ entity: ROOT, children: [] }] });
      const door = operations.addChild(ROOT, 'Door');
      operations.updateSelectedEntity(door);
      const namesOf = () =>
        [...engine.getEntitiesWith(components.Name)].map(([, { value }]) => value);
      return {
        sdk: { engine, components, operations } as unknown as SdkContextValue,
        door,
        namesOf,
      };
    };

    it('should put it beside the original', () => {
      const { sdk, door, namesOf } = openTab();

      expect(pasteEntities(sdk, { engine: sdk.engine, entities: [door] })).toBe(true);

      expect(namesOf()).toEqual(['Door', 'Door_2']);
      expect(sdk.operations.getSelectedEntities()).not.toContain(door);
    });

    it('should change nothing in another tab, where the same number is another entity', () => {
      const scene = openTab();
      const blueprint = openTab();
      expect(blueprint.door).toBe(scene.door);

      const copied = { engine: scene.sdk.engine, entities: [scene.door] };
      expect(pasteEntities(blueprint.sdk, copied)).toBe(false);

      expect(blueprint.namesOf()).toEqual(['Door']);
      expect(blueprint.sdk.operations.getSelectedEntities()).toEqual([blueprint.door]);
    });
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
