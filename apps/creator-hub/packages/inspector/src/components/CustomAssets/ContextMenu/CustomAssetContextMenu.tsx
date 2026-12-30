import React from 'react';
import { Item } from 'react-contexify';
import { t } from '../../../lib/i18n';
import { ContextMenu } from '../../ContexMenu/ContextMenu';
import { CUSTOM_ASSETS_CONTEXT_MENU_ID, type CustomAssetContextMenuProps } from './ContextMenu';

export function CustomAssetContextMenu() {
  return (
    <ContextMenu id={CUSTOM_ASSETS_CONTEXT_MENU_ID}>
      <Item
        onClick={({ props }) => {
          const { assetId, onAddToFilesystem } = props as CustomAssetContextMenuProps;
          onAddToFilesystem(assetId);
        }}
      >
        {t('Add to filesystem')}
      </Item>
      <Item
        onClick={({ props }) => {
          const { assetId, onRename } = props as CustomAssetContextMenuProps;
          onRename(assetId);
        }}
      >
        {t('Rename')}
      </Item>
      <Item
        onClick={({ props }) => {
          const { assetId, onDelete } = props as CustomAssetContextMenuProps;
          onDelete(assetId);
        }}
      >
        {t('Delete')}
      </Item>
    </ContextMenu>
  );
}
