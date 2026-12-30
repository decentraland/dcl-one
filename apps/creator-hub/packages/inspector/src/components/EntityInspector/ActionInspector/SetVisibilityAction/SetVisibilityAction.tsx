import React, { useCallback, useMemo, useState } from 'react';
import { type ActionPayload, type ActionType, Colliders } from '@dcl/asset-packs';
import { t } from '../../../../lib/i18n';
import { recursiveCheck } from '../../../../lib/utils/deep-equal';
import { Block } from '../../../Block';
import { Dropdown, InfoTooltip } from '../../../ui';
import { COLLISION_LAYERS } from '../../GltfInspector/utils';
import type { Props } from './types';

import './SetVisibilityAction.css';

function isValid(
  payload: Partial<ActionPayload<ActionType.SET_VISIBILITY>>,
): payload is ActionPayload<ActionType.SET_VISIBILITY> {
  return payload.visible !== undefined;
}

const SetVisibilityAction: React.FC<Props> = ({ value, onUpdate }: Props) => {
  const [payload, setPayload] = useState<Partial<ActionPayload<ActionType.SET_VISIBILITY>>>({
    ...value,
  });

  const handleUpdate = useCallback(
    (_payload: Partial<ActionPayload<ActionType.SET_VISIBILITY>>) => {
      setPayload(_payload);
      if (!recursiveCheck(_payload, value, 2) || !isValid(_payload)) return;
      onUpdate(_payload);
    },
    [setPayload, value, onUpdate],
  );

  const handleSetVisible = useCallback(
    ({ target: { value } }: React.ChangeEvent<HTMLSelectElement>) => {
      const visible = value === 'true';
      handleUpdate({
        ...payload,
        visible,
        collider: visible ? payload.collider : Colliders.CL_NONE,
      });
    },
    [payload, handleUpdate],
  );

  const handleChangeCollider = useCallback(
    ({ target: { value } }: React.ChangeEvent<HTMLSelectElement>) => {
      handleUpdate({ ...payload, collider: parseInt(value, 10) });
    },
    [payload, handleUpdate],
  );

  const renderPhysicsCollidersMoreInfo = useMemo(
    () => (
      <InfoTooltip
        text={t(
          'Use the Collider property to turn on or off physical or clickable interaction with this item.',
        )}
      />
    ),
    [],
  );

  return (
    <Block className="SetVisibilityActionContainer">
      <Dropdown
        label={t('Select Visibility')}
        options={[
          { value: 'true', label: t('Visible') },
          { value: 'false', label: t('Invisible') },
        ]}
        value={(payload.visible ?? true).toString()}
        onChange={handleSetVisible}
      />

      <Dropdown
        label={
          <>
            {t('Collider')} {renderPhysicsCollidersMoreInfo}
          </>
        }
        placeholder={t('Select Collider')}
        options={COLLISION_LAYERS}
        value={payload.collider}
        onChange={handleChangeCollider}
      />
    </Block>
  );
};

export default React.memo(SetVisibilityAction);
