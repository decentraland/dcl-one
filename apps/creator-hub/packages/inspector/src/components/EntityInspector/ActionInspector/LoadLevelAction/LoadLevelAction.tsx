import React, { useMemo } from 'react';

import { t } from '../../../../lib/i18n';
import { useLevels } from '../../../Levels';
import { Dropdown, InfoTooltip } from '../../../ui';
import type { Props } from './types';

const VIEWERS = [
  { label: t('Everyone'), value: 'everyone' },
  { label: t('Only the player who triggers it'), value: 'player' },
];

export function LoadLevelAction({ value: { level = '', onlyForMe = false }, onUpdate }: Props) {
  const { levels, isLoaded = false } = useLevels()?.state ?? {};
  const options = useMemo(
    () =>
      [...(levels?.values() ?? [])]
        .map(({ id, name }) => ({ label: name, value: id }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [levels],
  );
  const isMissing = isLoaded && !!level && !levels?.has(level);

  return (
    <div className="row">
      <Dropdown
        label={
          <>
            {t('Level')}{' '}
            <InfoTooltip
              text={t(
                'The level appears where this item is, in place of the one this item loaded before.',
              )}
              position="top center"
            />
          </>
        }
        placeholder={
          options.length || !isLoaded ? t('Select a level') : t('The scene has no levels yet')
        }
        options={options}
        value={level}
        disabled={!options.length}
        error={isMissing ? t('This level was deleted') : undefined}
        searchable
        onChange={event => onUpdate({ level: event.target.value, onlyForMe })}
      />
      <Dropdown
        label={t('Visible to')}
        options={VIEWERS}
        value={onlyForMe ? 'player' : 'everyone'}
        onChange={event => onUpdate({ level, onlyForMe: event.target.value === 'player' })}
      />
    </div>
  );
}
