import { useCallback, useRef } from 'react';
import { t } from '../../../../lib/i18n';
import { cx } from '../../../../lib/utils/cx';
import { ScaleOffIcon, ScaleOnIcon } from '../../../Icons/Design';

import type { Props } from './types';

import './Link.css';

export function Link({ field, getInputProps }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const inputProps = getInputProps(field, e => e.target.checked);
  const { value } = inputProps;

  const handleClick = useCallback(() => {
    if (inputRef.current) inputRef.current.click();
  }, [getInputProps]);

  return (
    <>
      <input
        ref={inputRef}
        checked={!!value}
        {...inputProps}
        type="checkbox"
        style={{ display: 'none' }}
      />
      <button
        type="button"
        className={cx('Link', { active: !!value })}
        aria-pressed={!!value}
        aria-label={t('Scale proportionally')}
        title={t('Scale proportionally')}
        onClick={handleClick}
      >
        {value ? <ScaleOnIcon /> : <ScaleOffIcon />}
      </button>
    </>
  );
}
