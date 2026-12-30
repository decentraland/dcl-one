import { useCallback } from 'react';

import { t } from '../../../lib/i18n';
import { withSdk } from '../../../hoc/withSdk';
import { useAllEntitiesHaveComponent } from '../../../hooks/sdk/useHasComponent';
import { useMultiComponentInput } from '../../../hooks/sdk/useComponentInput';
import { Block } from '../../Block';
import { Container } from '../../Container';
import { TextField, Dropdown, InfoTooltip } from '../../ui';
import { SHAPES } from '../MeshRendererInspector/utils';
import { MeshType } from '../MeshRendererInspector/types';
import { COLLISION_LAYERS } from '../GltfInspector/utils';
import { fromMeshCollider, toMeshCollider, isValidInput } from './utils';
import { type Props } from './types';

import styles from './MeshColliderInspector.module.css';

export default withSdk<Props>(({ sdk, entities, initialOpen = true }) => {
  const { MeshCollider } = sdk.components;

  const allEntitiesHaveMeshCollider = useAllEntitiesHaveComponent(entities, MeshCollider);
  const { getInputProps } = useMultiComponentInput(
    entities,
    MeshCollider,
    fromMeshCollider,
    toMeshCollider,
    { validateInput: isValidInput },
  );

  const handleRemove = useCallback(async () => {
    const { VisibilityComponent, GltfContainer } = sdk.components;

    for (const entity of entities) {
      const hasGltfContainer = GltfContainer.has(entity);
      const hasVisibility = VisibilityComponent.has(entity);

      sdk.operations.removeComponent(entity, MeshCollider);

      if (hasVisibility && !hasGltfContainer) {
        sdk.operations.removeComponent(entity, VisibilityComponent);
      }
    }

    await sdk.operations.dispatch();
  }, [sdk, entities, MeshCollider]);

  if (!allEntitiesHaveMeshCollider) return null;

  const mesh = getInputProps('mesh');

  return (
    <Container
      label={t('MeshCollider')}
      className="MeshCollider"
      initialOpen={initialOpen}
      rightContent={
        <InfoTooltip
          text={t(
            'MeshCollider defines the collision properties of an item, based on its invisible collision geometry. Collisions serve to make an item clickable or to block the player from walking through an item. To prevent camera collisions, set a same layer to both Physics and Pointer.',
          )}
          link="https://docs.decentraland.org/creator/scenes-sdk7/3d-content-essentials/colliders"
          type="help"
        />
      }
      component={MeshCollider}
      entity={entities}
      onRemoveContainer={handleRemove}
    >
      <Block className={styles.shapeRow}>
        <Dropdown
          label={t('Shape')}
          options={SHAPES}
          {...mesh}
        />
        <Dropdown
          label={t('Collision layer')}
          options={COLLISION_LAYERS}
          {...getInputProps('collisionMask')}
        />
      </Block>
      {mesh.value === MeshType.MT_CYLINDER && (
        <Block label={t('Radius')}>
          <TextField
            autoSelect
            leftLabel={t('Top')}
            type="number"
            {...getInputProps('radiusTop')}
          />
          <TextField
            autoSelect
            leftLabel={t('Bottom')}
            type="number"
            {...getInputProps('radiusBottom')}
          />
        </Block>
      )}
    </Container>
  );
});
