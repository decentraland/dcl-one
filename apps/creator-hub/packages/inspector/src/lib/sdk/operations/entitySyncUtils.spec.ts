import type { Entity, IEngine } from '@dcl/ecs';
import { Engine } from '@dcl/ecs';
import { ActionType } from '@dcl/asset-packs';
import type { SdkContextValue } from '../context';
import type { EditorComponents, SdkComponents } from '../components';
import { createComponents, createEditorComponents } from '../components';
import { createEnumEntityId } from '../enum-entity';
import {
  addSyncComponentsToEntities,
  getEntitiesSyncStatus,
  removeSyncComponentsFromEntities,
} from './entitySyncUtils';
import { createOperations } from './index';

describe('entitySyncUtils', () => {
  let engine: IEngine;
  let operations: ReturnType<typeof createOperations>;
  let sdk: SdkContextValue;
  let components: EditorComponents & SdkComponents;
  let dispatchMock: vi.Mock;

  beforeEach(() => {
    engine = Engine();
    components = {
      ...createComponents(engine),
      ...createEditorComponents(engine),
    };
    dispatchMock = vi.fn().mockResolvedValue(undefined);
    operations = createOperations(engine);
    operations.dispatch = dispatchMock;

    sdk = {
      engine,
      operations,
      components,
      enumEntity: createEnumEntityId(engine),
    } as SdkContextValue;
  });

  describe('addSyncComponentsToEntities', () => {
    it('should return an empty object for empty entities array', () => {
      const result = addSyncComponentsToEntities(sdk, []);
      expect(result).toEqual({});
      expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('should add SyncComponents and NetworkEntity to entities with valid components', () => {
      const entities = [512, 513, 514, 515] as Entity[];
      sdk.components.Animator.create(entities[1]);
      sdk.components.Animator.create(entities[3]);
      const result = addSyncComponentsToEntities(
        sdk,
        [entities[0], entities[1], entities[2], entities[3]],
        [sdk.components.Animator.componentId],
      );

      expect(result[entities[0]]).toBe(false);

      expect(result[entities[1]]).toBe(true);

      expect(result[entities[2]]).toBe(false);

      expect(result[entities[3]]).toBe(true);

      expect(sdk.components.SyncComponents.has(entities[1])).toBe(true);
      expect(sdk.components.NetworkEntity.has(entities[1])).toBe(true);
      expect(sdk.components.SyncComponents.has(entities[3])).toBe(true);
      expect(sdk.components.NetworkEntity.has(entities[3])).toBe(true);
      expect(dispatchMock).toHaveBeenCalledTimes(1);
    });

    it('should update existing SyncComponents with new component IDs', () => {
      const entity = 512 as Entity;
      sdk.components.Animator.create(entity);

      sdk.components.SyncComponents.create(entity, {
        componentIds: [sdk.components.Animator.componentId],
      });
      sdk.components.NetworkEntity.create(entity, {
        entityId: sdk.enumEntity.getNextEnumEntityId(),
        networkId: 0,
      });

      sdk.components.States.create(entity);

      expect(sdk.components.SyncComponents.get(entity).componentIds).toEqual([
        sdk.components.Animator.componentId,
      ]);

      const result = addSyncComponentsToEntities(
        sdk,
        [entity],
        [sdk.components.States.componentId],
      );

      expect(result[entity]).toBe(true);

      expect(sdk.components.SyncComponents.get(entity).componentIds).toContain(
        sdk.components.Animator.componentId,
      );
      expect(sdk.components.SyncComponents.get(entity).componentIds).toContain(
        sdk.components.States.componentId,
      );

      expect(dispatchMock).toHaveBeenCalledTimes(1);
    });

    it('should not update if component IDs already exist in SyncComponents', () => {
      const entity = 512 as Entity;
      sdk.components.Animator.create(entity);

      sdk.components.SyncComponents.create(entity, {
        componentIds: [sdk.components.Animator.componentId],
      });
      sdk.components.NetworkEntity.create(entity, {
        entityId: sdk.enumEntity.getNextEnumEntityId(),
        networkId: 0,
      });

      const result = addSyncComponentsToEntities(
        sdk,
        [entity],
        [sdk.components.Animator.componentId],
      );

      expect(result[entity]).toBe(false);

      expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('should detect components implied by Actions', () => {
      const entity = 512 as Entity;
      sdk.components.Animator.create(entity);
      sdk.components.States.create(entity);

      sdk.components.Actions.create(entity, {
        id: 1,
        value: [
          {
            name: 'Play Walk Animation',
            type: ActionType.PLAY_ANIMATION,
            jsonPayload: JSON.stringify({
              animation: 'walk',
            }),
          },
          {
            name: 'Set On',
            type: ActionType.SET_STATE,
            jsonPayload: JSON.stringify({
              state: 'on',
            }),
          },
        ],
      });

      const result = addSyncComponentsToEntities(
        sdk,
        [entity],
        [
          sdk.components.Animator.componentId,
          sdk.components.States.componentId,
          sdk.components.Tween.componentId,
        ],
      );

      expect(result[entity]).toBe(true);

      expect(sdk.components.SyncComponents.has(entity)).toBe(true);
      expect(sdk.components.SyncComponents.get(entity).componentIds).toContain(
        sdk.components.Animator.componentId,
      );
      expect(sdk.components.SyncComponents.get(entity).componentIds).toContain(
        sdk.components.States.componentId,
      );

      expect(sdk.components.SyncComponents.get(entity).componentIds).not.toContain(
        sdk.components.Tween.componentId,
      );

      expect(dispatchMock).toHaveBeenCalledTimes(1);
    });

    it('should prioritize Tween over Transform when adding both to a new SyncComponent', () => {
      const entity = 512 as Entity;
      sdk.components.Transform.create(entity);
      sdk.components.Tween.create(entity);

      const result = addSyncComponentsToEntities(
        sdk,
        [entity],
        [sdk.components.Transform.componentId, sdk.components.Tween.componentId],
      );

      expect(result[entity]).toBe(true);

      expect(sdk.components.SyncComponents.has(entity)).toBe(true);
      expect(sdk.components.SyncComponents.get(entity).componentIds).toContain(
        sdk.components.Tween.componentId,
      );
      expect(sdk.components.SyncComponents.get(entity).componentIds).not.toContain(
        sdk.components.Transform.componentId,
      );

      expect(dispatchMock).toHaveBeenCalledTimes(1);
    });

    it('should not add Tween to SyncComponents that already contain Transform', () => {
      const entity = 512 as Entity;
      sdk.components.Transform.create(entity);
      sdk.components.Tween.create(entity);

      sdk.components.SyncComponents.create(entity, {
        componentIds: [sdk.components.Transform.componentId],
      });
      sdk.components.NetworkEntity.create(entity, {
        entityId: sdk.enumEntity.getNextEnumEntityId(),
        networkId: 0,
      });

      const result = addSyncComponentsToEntities(sdk, [entity], [sdk.components.Tween.componentId]);

      expect(result[entity]).toBe(false);
      expect(sdk.components.SyncComponents.get(entity).componentIds).toContain(
        sdk.components.Transform.componentId,
      );
      expect(sdk.components.SyncComponents.get(entity).componentIds).not.toContain(
        sdk.components.Tween.componentId,
      );

      expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('should not add Transform to SyncComponents that already contain Tween', () => {
      const entity = 512 as Entity;
      sdk.components.Transform.create(entity);
      sdk.components.Tween.create(entity);

      sdk.components.SyncComponents.create(entity, {
        componentIds: [sdk.components.Tween.componentId],
      });
      sdk.components.NetworkEntity.create(entity, {
        entityId: sdk.enumEntity.getNextEnumEntityId(),
        networkId: 0,
      });

      const result = addSyncComponentsToEntities(
        sdk,
        [entity],
        [sdk.components.Transform.componentId],
      );

      expect(result[entity]).toBe(false);
      expect(sdk.components.SyncComponents.get(entity).componentIds).toContain(
        sdk.components.Tween.componentId,
      );
      expect(sdk.components.SyncComponents.get(entity).componentIds).not.toContain(
        sdk.components.Transform.componentId,
      );

      expect(dispatchMock).not.toHaveBeenCalled();
    });
  });

  describe('removeSyncComponentsFromEntities', () => {
    it('should return an empty object for empty entities array', async () => {
      const result = await removeSyncComponentsFromEntities(sdk, []);
      expect(result).toEqual({});
      expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('should remove SyncComponents and NetworkEntity from entities', async () => {
      const entities = [512, 513] as Entity[];
      sdk.components.SyncComponents.create(entities[0], {
        componentIds: [sdk.components.Animator.componentId],
      });
      sdk.components.NetworkEntity.create(entities[0], {
        entityId: sdk.enumEntity.getNextEnumEntityId(),
        networkId: 0,
      });

      expect(sdk.components.SyncComponents.has(entities[0])).toBe(true);
      expect(sdk.components.NetworkEntity.has(entities[0])).toBe(true);

      const result = await removeSyncComponentsFromEntities(sdk, [entities[0], entities[1]]);

      expect(result[entities[0]]).toBe(true);

      expect(result[entities[1]]).toBe(false);

      expect(sdk.components.SyncComponents.has(entities[0])).toBe(false);
      expect(sdk.components.NetworkEntity.has(entities[0])).toBe(false);

      expect(dispatchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getEntitiesSyncStatus', () => {
    it('should return sync status for entities', () => {
      const entities = [512, 513] as Entity[];
      sdk.components.SyncComponents.create(entities[1], {
        componentIds: [sdk.components.Animator.componentId, sdk.components.States.componentId],
      });
      sdk.components.NetworkEntity.create(entities[1], {
        entityId: sdk.enumEntity.getNextEnumEntityId(),
        networkId: 0,
      });

      const result = getEntitiesSyncStatus(sdk, entities);

      expect(result[entities[0]]).toEqual({
        hasSyncComponents: false,
        hasNetworkEntity: false,
        syncComponentIds: [],
      });

      expect(result[entities[1]]).toEqual({
        hasSyncComponents: true,
        hasNetworkEntity: true,
        syncComponentIds: [sdk.components.Animator.componentId, sdk.components.States.componentId],
      });
    });
  });
});
