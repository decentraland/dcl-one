import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cx } from '/@/lib/cx';

import styles from './DialogButton.module.css';

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  tone: 'primary' | 'secondary' | 'outline';
  /** `dialog` for a window's actions, `lg` for an empty view, `md` for a page title, `sm` for a section title. */
  size?: 'dialog' | 'lg' | 'md' | 'sm';
};

export const DialogButton = forwardRef<HTMLButtonElement, Props>(function DialogButton(
  { tone, size = 'dialog', className, ...props },
  ref,
) {
  return (
    <button
      {...props}
      ref={ref}
      className={cx(styles.root, className)}
      data-tone={tone}
      data-size={size}
    />
  );
});
