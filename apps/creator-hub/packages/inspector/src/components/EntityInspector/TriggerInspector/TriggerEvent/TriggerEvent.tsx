import React from 'react';
import { VscTrash as RemoveIcon } from 'react-icons/vsc';
import { IoIosGitBranch as ConditionalIcon } from 'react-icons/io';
import { TriggerType } from '@dcl/asset-packs';
import { t } from '../../../../lib/i18n';
import { Block } from '../../../Block';
import { Button } from '../../../Button';
import { Dropdown } from '../../../ui/Dropdown';
import MoreOptionsMenu from '../../MoreOptionsMenu';

import type { Props } from './types';

import './TriggerEvent.css';

const TriggerMapOption: Record<string, string> = {
  [TriggerType.ON_CLICK]: t('On Click'),
  [TriggerType.ON_INPUT_ACTION]: t('On Input Action'),
  [TriggerType.ON_SPAWN]: t('On Spawn'),
  [TriggerType.ON_STATE_CHANGE]: t('On State Change'),
  [TriggerType.ON_COUNTER_CHANGE]: t('On Counter Change'),
  [TriggerType.ON_TWEEN_END]: t('On Tween End'),
  [TriggerType.ON_PLAYER_ENTERS_AREA]: t('Player Enters Area'),
  [TriggerType.ON_PLAYER_LEAVES_AREA]: t('Player Leaves Area'),
  [TriggerType.ON_DELAY]: t('On Delay'),
  [TriggerType.ON_LOOP]: t('On Loop'),
  [TriggerType.ON_CLONE]: t('On Clone'),
  [TriggerType.ON_CLICK_IMAGE]: t('On Click Image'),
  [TriggerType.ON_DAMAGE]: t('On Damage'),
  [TriggerType.ON_GLOBAL_CLICK]: t('On Global Click'),
  [TriggerType.ON_GLOBAL_PRIMARY]: t('On Global Primary'),
  [TriggerType.ON_GLOBAL_SECONDARY]: t('On Global Secondary'),
  [TriggerType.ON_TICK]: t('On Tick'),
  [TriggerType.ON_HEAL_PLAYER]: t('On Heal Player'),
};

export const TriggerEvent = ({
  trigger,
  availableTriggers,
  onChangeTriggerType,
  onAddNewTriggerCondition,
  onRemoveTriggerEvent,
  children,
}: Props) => {
  return (
    <Block className="TriggerEventContainer">
      <div className="TriggerEventTitle">
        <span>{t('Trigger Event')}</span>
        <div className="RightContent">
          <MoreOptionsMenu className="TriggerEventMenu">
            <Button
              variant="secondary"
              size="sm"
              className="AddTriggerConditionButton"
              onClick={onAddNewTriggerCondition}
            >
              <ConditionalIcon /> {t('Add Trigger Condition')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="RemoveButton"
              onClick={onRemoveTriggerEvent}
            >
              <RemoveIcon /> {t('Remove Trigger Event')}
            </Button>
          </MoreOptionsMenu>
        </div>
      </div>
      <Dropdown
        options={availableTriggers.map(availableTrigger => ({
          label: TriggerMapOption[availableTrigger],
          value: availableTrigger,
        }))}
        value={trigger.type}
        onChange={onChangeTriggerType}
      />
      {children}
    </Block>
  );
};

export default React.memo(TriggerEvent);
