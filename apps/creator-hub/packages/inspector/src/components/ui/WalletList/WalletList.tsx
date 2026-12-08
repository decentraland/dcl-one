import React, { useCallback } from 'react';

import { Block } from '../../Block';
import { Button } from '../../Button';
import { AddButton } from '../../EntityInspector/AddButton';
import MoreOptionsMenu from '../../EntityInspector/MoreOptionsMenu';
import { InfoTooltip } from '../InfoTooltip';
import { Label } from '../Label';
import { WalletField } from '../WalletField';
import type { Props } from './types';

import './WalletList.css';

const WalletList: React.FC<Props> = ({ label, info, addLabel, removeLabel, value, onChange }) => {
  const handleAdd = useCallback(() => onChange([...value, '']), [value, onChange]);

  const handleUpdate = useCallback(
    (index: number) => (event: React.ChangeEvent<HTMLInputElement>) =>
      onChange(value.map((address, idx) => (idx === index ? event.target.value : address))),
    [value, onChange],
  );

  const handleRemove = useCallback(
    (index: number) => () => onChange(value.filter((_, idx) => idx !== index)),
    [value, onChange],
  );

  return (
    <Block className="WalletList">
      <div className="label-with-info">
        <Label text={label} />
        {info ? (
          <InfoTooltip
            text={info}
            type="help"
          />
        ) : null}
      </div>
      {value.map((address, index) => (
        <div
          className="row"
          key={`${index}-${address}`}
        >
          <WalletField
            aria-label={`Wallet address ${index + 1}`}
            value={address}
            onChange={handleUpdate(index)}
          />
          <MoreOptionsMenu>
            <Button
              variant="secondary"
              size="sm"
              aria-label={`${removeLabel} ${index + 1}`}
              onClick={handleRemove(index)}
            >
              {removeLabel}
            </Button>
          </MoreOptionsMenu>
        </div>
      ))}
      <AddButton onClick={handleAdd}>{addLabel}</AddButton>
    </Block>
  );
};

export default React.memo(WalletList);
