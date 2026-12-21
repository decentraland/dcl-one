/** @jsx ReactEcs.createElement */
import ReactEcs, { Dropdown, Label, UiEntity } from '@dcl/sdk/react-ecs';
import { VisibilityComponent, type Entity, type IEngine } from '@dcl/sdk/ecs';
import {
  getActionEvents,
  getComponents,
  getPayload,
  type Action,
} from '@dcl/asset-packs/dist/definitions';
import {
  COLORS,
  RADIUS,
  SPACING,
  TYPE,
  FieldLabel,
  getSmartItems,
  state,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import {
  selectSmartItem,
  setSmartItemAction,
  setSmartItemVisibility,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/actions';
import { PillButton } from './controls';

// The admin panel's smart items tab: pick one of the smart items listed in the item's settings,
// play one of its actions, or hide and show it.

type SmartItem = ReturnType<typeof getSmartItems>[number];

function itemActions(engine: IEngine, item: SmartItem | undefined): Action[] {
  const { Actions } = getComponents(engine);
  if (!item || !Actions.has(item.entity as Entity)) return [];
  return Array.from(Actions.get(item.entity as Entity).value);
}

/** Whether the Action picker can be used, and what it says while nothing is picked. */
export function actionPickerState(hasSelection: boolean, actionCount: number) {
  const hasNoActions = hasSelection && actionCount === 0;
  return {
    disabled: !hasSelection || hasNoActions,
    emptyLabel: hasNoActions ? 'This item has no actions' : 'Select action',
  };
}

/**
 * The action the tab shows and plays for a smart item: the admin's pick, else the item's default,
 * else its first action. A name that isn't one of the item's own actions (a stale pick, or a
 * default that was removed) never wins, so the picker and the Play button always agree.
 */
export function resolveSelectedAction<T extends { name: string }>(
  actions: readonly T[],
  pickedAction: string | undefined,
  defaultAction: string | undefined,
): { index: number; action: T | undefined } {
  for (const name of [pickedAction, defaultAction]) {
    const index = name ? actions.findIndex(action => action.name === name) : -1;
    if (index >= 0) return { index, action: actions[index] };
  }
  return actions.length > 0 ? { index: 0, action: actions[0] } : { index: -1, action: undefined };
}

function playAction(item: SmartItem, action: Action) {
  getActionEvents(item.entity as Entity).emit(action.name, getPayload(action));
}

function toggleVisibility(item: SmartItem) {
  const entity = item.entity as Entity;
  const visible = !state.smartItemsControl.smartItems.get(entity)?.visible;
  setSmartItemVisibility(entity, visible);
  VisibilityComponent.getOrCreateMutable(entity).visible = visible;
}

const DROPDOWN_TRANSFORM = {
  width: '100%' as const,
  height: 40,
  borderRadius: RADIUS.md,
  borderWidth: 1,
  borderColor: COLORS.inputBorder,
};

export function SmartItemsControl({ engine }: { engine: IEngine }) {
  const smartItems = getSmartItems(engine);
  const selectedIndex = state.smartItemsControl.selectedSmartItem;
  const selected = selectedIndex !== undefined ? smartItems[selectedIndex] : undefined;
  const actions = itemActions(engine, selected);
  const itemState = selected
    ? state.smartItemsControl.smartItems.get(selected.entity as Entity)
    : undefined;
  const { index: actionIndex, action } = resolveSelectedAction(
    actions,
    itemState?.selectedAction,
    selected?.defaultAction,
  );
  const picker = actionPickerState(!!selected, actions.length);

  return (
    <UiEntity
      key="SmartItemsControl"
      uiTransform={{ flexDirection: 'column', width: '100%', padding: SPACING.xxl }}
    >
      <Label
        value="<b>Smart item actions</b>"
        fontSize={TYPE.title}
        color={COLORS.textPrimary}
        uiTransform={{ margin: { bottom: SPACING.xl } }}
      />

      <UiEntity
        uiTransform={{ flexDirection: 'column', width: '100%', margin: { bottom: SPACING.xl } }}
      >
        <FieldLabel text="Smart item" />
        <Dropdown
          acceptEmpty
          emptyLabel="Select smart item"
          options={smartItems.map(item => item.customName)}
          selectedIndex={selectedIndex ?? -1}
          onChange={idx => {
            const item = smartItems[idx];
            if (item) selectSmartItem(idx, item.entity as Entity, item.defaultAction);
          }}
          textAlign="middle-left"
          fontSize={TYPE.body}
          color={COLORS.inputText}
          uiTransform={DROPDOWN_TRANSFORM}
          uiBackground={{ color: COLORS.inputBackground }}
        />
      </UiEntity>

      <UiEntity
        uiTransform={{ flexDirection: 'column', width: '100%', margin: { bottom: SPACING.xl } }}
      >
        <FieldLabel text="Action" />
        <Dropdown
          key={`action-${selected?.entity ?? 'none'}`}
          acceptEmpty
          emptyLabel={picker.emptyLabel}
          options={actions.map(item => item.name)}
          selectedIndex={actionIndex}
          disabled={picker.disabled}
          onChange={idx => {
            if (selected && actions[idx]) {
              setSmartItemAction(selected.entity as Entity, actions[idx].name);
            }
          }}
          textAlign="middle-left"
          fontSize={TYPE.body}
          color={COLORS.inputText}
          uiTransform={DROPDOWN_TRANSFORM}
          uiBackground={{
            color: picker.disabled ? COLORS.disabledBackground : COLORS.inputBackground,
          }}
        />
      </UiEntity>

      <UiEntity uiTransform={{ flexDirection: 'row', width: '100%' }}>
        <PillButton
          id="smart_items_control_restart"
          label="Play action"
          iconName="play"
          variant="filled"
          disabled={!selected || !action}
          uiTransform={{ flexGrow: 1, flexBasis: 0, margin: { right: SPACING.md } }}
          onClick={() => {
            if (selected && action) playAction(selected, action);
          }}
        />
        <PillButton
          id="smart_items_control_hide_show"
          label={`${itemState?.visible ? 'Hide' : 'Show'} entity`}
          iconName="eyeoff"
          variant="outlined"
          disabled={!selected}
          uiTransform={{ flexGrow: 1, flexBasis: 0 }}
          onClick={() => {
            if (selected) toggleVisibility(selected);
          }}
        />
      </UiEntity>
    </UiEntity>
  );
}
