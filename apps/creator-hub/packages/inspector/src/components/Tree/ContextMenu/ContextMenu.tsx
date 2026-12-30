import React from 'react';
import { Item } from 'react-contexify';

import { t } from '../../../lib/i18n';
import { ContextMenu as Menu } from '../../ContexMenu';
import { AddChildIcon, DeleteIcon, DuplicateIcon, RenameIcon } from '../../Icons/ContextMenu';
import { useContextMenu } from '../../../hooks/sdk/useContextMenu';

export interface Props {
  id: string;
  enableAdd?: boolean;
  enableEdit?: boolean;
  enableRemove?: boolean;
  enableDuplicate?: boolean;
  addChildLabel?: string;
  addChildIcon?: JSX.Element;
  onAddChild: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onDuplicate: () => void;
  extra?: JSX.Element | null;
}

function ContextMenu({
  id,
  enableAdd = true,
  enableEdit = true,
  enableRemove = true,
  enableDuplicate = true,
  addChildLabel = t('Add child'),
  addChildIcon = <AddChildIcon />,
  onAddChild,
  onEdit,
  onRemove,
  onDuplicate,
  extra,
}: Props) {
  const { handleAction } = useContextMenu();
  const someActionIsEnabled = enableAdd || enableEdit || enableRemove || enableDuplicate;

  if (!someActionIsEnabled && !extra) return null;

  return (
    <Menu id={id}>
      <Item
        hidden={!enableEdit}
        itemID="rename"
        id="rename"
        onClick={handleAction(onEdit)}
      >
        <RenameIcon /> {t('Rename')}
      </Item>
      <Item
        hidden={!enableAdd}
        itemID="add-child"
        id="add-child"
        onClick={handleAction(onAddChild)}
      >
        {addChildIcon} {addChildLabel}
      </Item>
      <Item
        hidden={!enableDuplicate}
        itemID="duplicate"
        id="duplicate"
        onClick={handleAction(onDuplicate)}
      >
        <DuplicateIcon /> {t('Duplicate')}
      </Item>
      <Item
        hidden={!enableRemove}
        itemID="delete"
        id="delete"
        onClick={handleAction(onRemove)}
      >
        <DeleteIcon /> {t('Delete')}
      </Item>
      {extra}
    </Menu>
  );
}

export default React.memo(ContextMenu);
