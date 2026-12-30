import React from 'react';
import { contextMenu, Item, Separator } from 'react-contexify';
import {
  EditorHexagons,
  EditorNodeTypePrefab,
  GeneralAdd,
  GeneralCopy,
  GeneralDelete,
  GeneralEdit,
  GeneralReset,
} from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { ContextMenu } from '../ContexMenu/ContextMenu';
import type { Shared } from './context';
import { getShared, useLevels, useMyLevels } from './context';
import { usePlacing } from './usePlacing';

import styles from './Panel.module.css';

const MENU_ID = 'level-menu';

export function openLevelMenu(event: React.MouseEvent, id: string) {
  event.preventDefault();
  contextMenu.show({ id: MENU_ID, event, props: { id } });
}

type ItemProps = { props?: { id: string } };

/** What can be done with the level of a card. One menu serves all of them. */
export function LevelMenu() {
  const levels = useLevels();
  const myLevels = useMyLevels();
  const placing = usePlacing();
  if (!levels) return null;
  const { tabs, actions, setCard } = levels;
  const withId = (action: (id: string) => void) => (args: ItemProps) => {
    if (args.props) action(args.props.id);
  };
  const isShared = (props: ItemProps['props'], ...states: Shared[]) =>
    !!props && !!myLevels && states.includes(getShared(myLevels, props.id));
  return (
    <ContextMenu id={MENU_ID}>
      {tabs && (
        <Item
          itemID="open"
          onClick={withId(id => tabs.open(id))}
        >
          <EditorNodeTypePrefab
            size={16}
            className={styles.menuMark}
            aria-hidden
          />
          {t('Open')}
          <kbd className={styles.menuKey}>↵</kbd>
        </Item>
      )}
      <Item
        itemID="place"
        disabled={({ props }: ItemProps) => !props || !placing.canPlace(props.id)}
        onClick={withId(id => void actions.place(id))}
      >
        <GeneralAdd
          size={16}
          aria-hidden
        />
        {placing.label}
      </Item>
      <Item
        itemID="select-copies"
        onClick={withId(id => void actions.selectAll(id, { inScene: true }))}
      >
        <EditorHexagons
          size={16}
          aria-hidden
        />
        {t('Select all copies')}
      </Item>
      <Separator />
      <Item
        itemID="rename"
        onClick={withId(id => setCard({ selected: id, renaming: id }))}
      >
        <GeneralEdit
          size={16}
          aria-hidden
        />
        {t('Rename')}
      </Item>
      <Item
        itemID="duplicate"
        onClick={withId(id => void actions.duplicate(id))}
      >
        <GeneralCopy
          size={16}
          aria-hidden
        />
        {t('Duplicate')}
      </Item>
      {myLevels && (
        <Item
          itemID="save-to-my-levels"
          hidden={({ props }: ItemProps) => !isShared(props, 'none', 'unknown')}
          disabled={({ props }: ItemProps) => isShared(props, 'unknown')}
          onClick={withId(id => void myLevels.save(id))}
        >
          <GeneralAdd
            size={16}
            className={styles.menuMark}
            aria-hidden
          />
          {t('Save to My levels')}
        </Item>
      )}
      {myLevels && (
        <Item
          itemID="update-in-my-levels"
          hidden={({ props }: ItemProps) => !isShared(props, 'other')}
          onClick={withId(id => void myLevels.save(id))}
        >
          <GeneralAdd
            size={16}
            className={styles.menuMark}
            aria-hidden
          />
          {t('Update in My levels')}
        </Item>
      )}
      {myLevels && (
        <Item
          itemID="get-from-my-levels"
          hidden={({ props }: ItemProps) => !isShared(props, 'other')}
          onClick={withId(myLevels.get)}
        >
          <GeneralReset
            size={16}
            aria-hidden
          />
          {t('Get the version from My levels')}
        </Item>
      )}
      <Item
        itemID="delete"
        onClick={withId(actions.remove)}
      >
        <GeneralDelete
          size={16}
          aria-hidden
        />
        {t('Delete')}
      </Item>
    </ContextMenu>
  );
}
