import React from 'react';
import { GeneralCheck } from '@dcl/one-ui';
import { cx } from '../../../lib/utils/cx';
import type { MenuItemProps } from './types';
import styles from './Menu.module.css';

// Only a label cut off by its box gets a hover tooltip with its full text.
function showFullTextWhenCut(e: React.MouseEvent<HTMLElement>) {
  const el = e.currentTarget;
  el.title = el.scrollWidth > el.clientWidth ? (el.textContent ?? '') : '';
}

/** One row of a Menu, at the design system's 26px size. */
const MenuItem = React.forwardRef<HTMLDivElement, MenuItemProps>((props, ref) => {
  const {
    type = 'option',
    label,
    icon,
    checked,
    trailing,
    tone = 'default',
    active,
    disabled,
    className,
    ...rest
  } = props;

  if (type === 'divider') {
    return (
      <div
        ref={ref}
        role="separator"
        className={cx(styles.divider, className)}
      />
    );
  }

  if (type === 'section-title') {
    return (
      <div
        ref={ref}
        className={cx(styles.sectionTitle, className)}
        {...rest}
      >
        {label}
      </div>
    );
  }

  return (
    <div
      ref={ref}
      className={cx(styles.option, className, {
        [styles.active]: !!active,
        [styles.disabled]: !!disabled,
        [styles.destructive]: tone === 'destructive',
      })}
      aria-disabled={disabled || undefined}
      {...rest}
    >
      {checked === undefined ? null : (
        <span className={styles.icon}>
          {checked ? (
            <GeneralCheck
              size={16}
              aria-hidden
            />
          ) : null}
        </span>
      )}
      {icon ? <span className={styles.icon}>{icon}</span> : null}
      <span
        className={styles.label}
        onMouseEnter={showFullTextWhenCut}
      >
        {label}
      </span>
      {trailing ? <span className={styles.trailing}>{trailing}</span> : null}
    </div>
  );
});

export default React.memo(MenuItem);
