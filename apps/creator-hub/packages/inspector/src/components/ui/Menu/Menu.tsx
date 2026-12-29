import React from 'react';
import { cx } from '../../../lib/utils/cx';
import type { MenuProps } from './types';
import styles from './Menu.module.css';

/**
 * The design system's menu panel. Past its height the rows scroll and the header stays, with the
 * scrollbar in its own lane beside the rows.
 */
const Menu = React.forwardRef<HTMLDivElement, MenuProps>((props, ref) => {
  const { header, itemsProps, className, children, ...rest } = props;
  return (
    <div
      ref={ref}
      className={cx(styles.menu, className)}
      {...rest}
    >
      {header}
      <div
        {...itemsProps}
        className={cx(styles.items, itemsProps?.className)}
      >
        {children}
      </div>
    </div>
  );
});

export default React.memo(Menu);
