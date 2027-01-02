import React, { useCallback, useImperativeHandle, useRef } from 'react';
import { GeneralClose, GeneralSearch } from '@dcl/one-ui';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';
import type { Props } from './types';
import styles from './SearchField.module.css';

/** The design system's translucent search bar, at its 26px size. */
const SearchField = React.forwardRef<HTMLInputElement, Props>((props, ref) => {
  const {
    value,
    onChange,
    placeholder = t('Search'),
    autoFocus,
    className,
    inputProps,
    onClick,
  } = props;
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => inputRef.current as HTMLInputElement);

  const handleClear = useCallback(() => {
    onChange('');
    inputRef.current?.focus();
  }, [onChange]);

  // A press on the icon, the padding or the clear button keeps the focus in the input, so typing
  // goes on and a popup that closes on blur stays open.
  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === inputRef.current) return;
    e.preventDefault();
    inputRef.current?.focus();
  }, []);

  return (
    <div
      className={cx(styles.root, className)}
      onMouseDown={handleMouseDown}
      onClick={onClick}
    >
      <GeneralSearch
        className={styles.icon}
        size={14}
        aria-hidden
      />
      <input
        ref={inputRef}
        className={styles.input}
        type="text"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        onChange={e => onChange(e.target.value)}
        {...inputProps}
      />
      {value ? (
        <button
          type="button"
          className={styles.clear}
          aria-label={t('Clear search')}
          onClick={handleClear}
        >
          <GeneralClose
            size={8}
            aria-hidden
          />
        </button>
      ) : null}
    </div>
  );
});

export default React.memo(SearchField);
