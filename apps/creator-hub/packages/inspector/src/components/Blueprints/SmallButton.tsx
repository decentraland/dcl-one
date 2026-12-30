import type { ButtonHTMLAttributes } from 'react';
import React from 'react';

import { cx } from '../../lib/utils/cx';
import { Button } from '../Button';

import styles from './SmallButton.module.css';

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary';
  /** In the colour of the blueprints: what leads to one. */
  tinted?: boolean;
};

/** The button of the blueprint cards and bars. */
export const SmallButton = ({ tinted, className, variant = 'secondary', ...props }: Props) => (
  <Button
    variant={variant}
    size="sm"
    className={cx(styles.button, { [styles.tinted]: tinted }, className)}
    {...props}
  />
);
