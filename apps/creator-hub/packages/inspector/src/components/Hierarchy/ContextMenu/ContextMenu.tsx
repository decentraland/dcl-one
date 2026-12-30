import { useCallback } from 'react';
import { Item, Submenu, Separator } from 'react-contexify';
import { EditorHexagons, EditorLink, EditorNodeTypePrefab } from '@dcl/one-ui';
import type { Entity } from '@dcl/ecs';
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
import { canRearrange, findCopy } from '../../../lib/sdk/blueprints';
import { useBlueprints } from '../../Blueprints';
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
  const blueprints = useBlueprints();
  const canCreateBlueprint =
    !!blueprints && !!sdk && !isRoot(value) && canRearrange(sdk.engine, value);
  const found = blueprints && sdk ? findCopy(sdk.engine, value) : null;
  const copy = found?.top === value && !hasMultipleSelection ? found : null;
  const blueprint = copy && blueprints?.state.blueprints.get(copy.link.blueprint);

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

  const handleCreateBlueprint = useCallback(
    () => blueprints?.startCreating(hasMultipleSelection ? selectedEntities : [value]),
    [blueprints, hasMultipleSelection, selectedEntities, value],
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
          {blueprint && blueprints?.tabs && (
            <Item
              itemID="open-blueprint"
              onClick={() => blueprints.tabs?.open(blueprint.id, copy.top)}
            >
              <EditorNodeTypePrefab
                size={16}
                color="var(--blueprint)"
                aria-hidden
              />
              Open {blueprint.name}
            </Item>
          )}
          <Item
            itemID="select-copies"
            onClick={() => void blueprints?.actions.selectAll(copy.link.blueprint)}
          >
            <EditorHexagons
              size={16}
              aria-hidden
            />
            Select all copies
          </Item>
          <Item
            itemID="unlink-copy"
            onClick={() => void blueprints?.actions.unlink(copy)}
          >
            <EditorLink
              size={16}
              aria-hidden
            />
            Unlink from blueprint
          </Item>
          <Separator />
        </>
      )}
      <Item onClick={handleAction(handleCreateCustomAsset)}>
        <CustomAssetIcon />
        Create Custom Item
      </Item>
      {canCreateBlueprint && (
        <Item
          itemID="create-blueprint"
          onClick={handleAction(handleCreateBlueprint)}
        >
          <EditorNodeTypePrefab
            size={16}
            aria-hidden
          />
          Create Blueprint
        </Item>
      )}
      {!hasMultipleSelection && availableComponents.length > 0 && (
        <>
          <Separator />
          <Submenu
            label="Add component"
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
