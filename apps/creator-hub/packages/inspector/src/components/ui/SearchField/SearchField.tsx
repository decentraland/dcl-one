import React, { useCallback, useImperativeHandle, useRef } from 'react';
import { GeneralClose, GeneralSearch } from '@dcl/one-ui';
import { cx } from '../../../lib/utils/cx';
import type { Props } from './types';
import styles from './SearchField.module.css';

/** The design system's translucent search bar, at its 26px size. */
const SearchField = React.forwardRef<HTMLInputElement, Props>((props, ref) => {
  const {
    value,
    onChange,
    placeholder = 'Search',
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

  return (
    <div
      className={cx(styles.root, className)}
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
          aria-label="Clear search"
          // Keeps the focus in the input, so a popup that closes on blur stays open.
          onMouseDown={e => e.preventDefault()}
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
