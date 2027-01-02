import React from 'react';
import { contextMenu, Item, Separator } from 'react-contexify';
import { GeneralAdd, GeneralDelete, GeneralEdit, GeneralReset } from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { ContextMenu } from '../ContexMenu/ContextMenu';
import { getMyCard, useLevels, useMyLevels } from './context';

import styles from './Panel.module.css';

const MENU_ID = 'my-level-menu';
const FAILED_MENU_ID = 'failed-item-menu';
const BROKEN_MENU_ID = 'broken-level-menu';

const open = (menu: string) => (event: React.MouseEvent, id: string) => {
  event.preventDefault();
  contextMenu.show({ id: menu, event, props: { id } });
};
export const openMyLevelMenu = open(MENU_ID);
export const openFailedItemMenu = open(FAILED_MENU_ID);
export const openBrokenLevelMenu = open(BROKEN_MENU_ID);

type ItemProps = { props?: { id: string } };

/** What can be done with a card of My levels. One menu serves all of a kind. */
export function MyLevelMenus() {
  const levels = useLevels();
  const mine = useMyLevels();
  if (!levels || !mine) return null;
  const withId = (action: (id: string) => void) => (args: ItemProps) => {
    if (args.props) action(args.props.id);
  };
  const deleteItem = (
    <Item
      itemID="delete"
      onClick={withId(mine.remove)}
    >
      <GeneralDelete
        size={16}
        aria-hidden
      />
      {t('Delete')}
    </Item>
  );
  const retryItem = (
    <Item
      itemID="retry"
      onClick={withId(id => void mine.retry(id))}
    >
      <GeneralReset
        size={16}
        aria-hidden
      />
      {t('Try again')}
    </Item>
  );
  return (
    <>
      <ContextMenu id={MENU_ID}>
        <Item
          itemID="place"
          onClick={withId(id => void mine.place(id))}
        >
          <GeneralAdd
            size={16}
            className={styles.menuMark}
            aria-hidden
          />
          {t('Place in scene')}
          <kbd className={styles.menuKey}>↵</kbd>
        </Item>
        <Separator />
        <Item
          itemID="rename"
          onClick={withId(id =>
            levels.setCard({ selected: getMyCard(id), renaming: getMyCard(id) }),
          )}
        >
          <GeneralEdit
            size={16}
            aria-hidden
          />
          {t('Rename')}
        </Item>
        {deleteItem}
      </ContextMenu>
      <ContextMenu id={FAILED_MENU_ID}>
        {retryItem}
        <Item
          itemID="hide"
          onClick={withId(id => void mine.hide(id))}
        >
          <GeneralDelete
            size={16}
            aria-hidden
          />
          {t('Hide')}
        </Item>
      </ContextMenu>
      <ContextMenu id={BROKEN_MENU_ID}>
        {retryItem}
        {deleteItem}
      </ContextMenu>
    </>
  );
}
