import { useCallback } from 'react';
import { Item, Submenu, Separator } from 'react-contexify';
import { EditorHexagons, EditorLink, EditorNodeTypePrefab } from '@dcl/one-ui';
import type { Entity } from '@dcl/ecs';
import { t } from '../../../lib/i18n';
import { useContextMenu } from '../../../hooks/sdk/useContextMenu';
import { isRoot, useEntityComponent } from '../../../hooks/sdk/useEntityComponent';
import { getComponentValue } from '../../../hooks/sdk/useComponentValue';
import { useSdk } from '../../../hooks/sdk/useSdk';
import { analytics, Event } from '../../../lib/logic/analytics';
import { getAssetByModel } from '../../../lib/logic/catalog';
import CustomAssetIcon from '../../Icons/CustomAsset';
import { useEntitiesWith } from '../../../hooks/sdk/useEntitiesWith';
import { useAppDispatch, useAppSelector } from '../../../redux/hooks';
import { stageCustomAsset } from '../../../redux/data-layer';
import { getSelectedAssetsTab, selectAssetsTab } from '../../../redux/ui';
import { AssetsTab } from '../../../redux/ui/types';
import { canRearrange, findCopy } from '../../../lib/sdk/levels';
import { useAreCustomItemsLevels, useLevels } from '../../Levels';
import { useTree } from '../../../hooks/sdk/useTree';

const ContextMenu = (value: Entity) => {
  const sdk = useSdk();
  const { getComponents, addComponent, getAvailableComponents } = useEntityComponent();
  const { handleAction } = useContextMenu();
  const components = getComponents(value, true);
  const availableComponents = getAvailableComponents(value);
  const selectedEntities = useEntitiesWith(components => components.Selection);
  const hasMultipleSelection = selectedEntities.length > 1;
  const dispatch = useAppDispatch();
  const currentTab = useAppSelector(getSelectedAssetsTab);
  const { select } = useTree();
  const levels = useLevels();
  const areCustomItemsLevels = useAreCustomItemsLevels();
  const canCreateLevel = !!levels && !!sdk && !isRoot(value) && canRearrange(sdk.engine, value);
  const found = levels && sdk ? findCopy(sdk.engine, value) : null;
  const copy = found?.top === value && !hasMultipleSelection ? found : null;
  const level = copy && levels?.state.levels.get(copy.link.level);

  const handleCreateCustomAsset = useCallback(async () => {
    if (!sdk) return;
    // If not a multi-selection, ensure the right-clicked entity is selected
    if (!hasMultipleSelection) {
      await select(value);
    }
    const initialName = sdk.components.Name.get(value).value;
    dispatch(
      stageCustomAsset({
        entities: hasMultipleSelection ? selectedEntities : [value],
        previousTab: currentTab,
        initialName,
      }),
    );
    dispatch(selectAssetsTab({ tab: AssetsTab.CreateCustomAsset }));
  }, [selectedEntities, dispatch, currentTab, sdk, value, select, hasMultipleSelection]);

  const handleCreateLevel = useCallback(
    () => levels?.startCreating(hasMultipleSelection ? selectedEntities : [value]),
    [levels, hasMultipleSelection, selectedEntities, value],
  );

  const handleAddComponent = async (id: string) => {
    // Only allow adding components when a single entity is selected
    if (hasMultipleSelection) return;

    // Ensure the right-clicked entity is selected
    await select(value);
    addComponent(value, Number(id));
    if (sdk) {
      const gltfContainer = getComponentValue(value, sdk.components.GltfContainer);
      const asset = getAssetByModel(gltfContainer.src);
      analytics.track(Event.ADD_COMPONENT, {
        componentName: (components.get(Number(id)) ?? '').toString(),
        itemId: asset?.id,
        itemPath: gltfContainer.src,
      });
    }
  };

  return (
    <>
      {copy && (
        <>
          {level && levels?.tabs && (
            <Item
              itemID="open-level"
              onClick={() => levels.tabs?.open(level.id, copy.top)}
            >
              <EditorNodeTypePrefab
                size={16}
                color="var(--level)"
                aria-hidden
              />
              {t('Open {name}', { name: level.name })}
            </Item>
          )}
          <Item
            itemID="select-copies"
            onClick={() => void levels?.actions.selectAll(copy.link.level)}
          >
            <EditorHexagons
              size={16}
              aria-hidden
            />
            {t('Select all copies')}
          </Item>
          <Item
            itemID="unlink-copy"
            onClick={() => void levels?.actions.unlink(copy)}
          >
            <EditorLink
              size={16}
              aria-hidden
            />
            {t('Unlink from level')}
          </Item>
          <Separator />
        </>
      )}
      {!areCustomItemsLevels && (
        <Item onClick={handleAction(handleCreateCustomAsset)}>
          <CustomAssetIcon />
          {t('Create Custom Item')}
        </Item>
      )}
      {canCreateLevel && (
        <Item
          itemID="create-level"
          onClick={handleAction(handleCreateLevel)}
        >
          <EditorNodeTypePrefab
            size={16}
            aria-hidden
          />
          {t('Create Level')}
        </Item>
      )}
      {!hasMultipleSelection && availableComponents.length > 0 && (
        <>
          <Separator />
          <Submenu
            label={t('Add component')}
            itemID="add-component"
          >
            {availableComponents.map(
              ({ id, name, isOnEntity }) =>
                !isOnEntity && (
                  <Item
                    key={id}
                    id={id.toString()}
                    itemID={name}
                    onClick={handleAction(handleAddComponent)}
                  >
                    {name}
                  </Item>
                ),
            )}
          </Submenu>
        </>
      )}
    </>
  );
};

export default ContextMenu;
