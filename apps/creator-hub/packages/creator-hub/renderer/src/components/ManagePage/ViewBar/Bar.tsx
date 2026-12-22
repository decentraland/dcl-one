import type { ComponentProps } from 'react';
import { cx } from '/@/lib/cx';
import type { TranslationPath } from '/@/modules/store/translation/types';
import { SortBy } from '/shared/types/manage';

import { FiltersBar } from '../../FiltersBar';

import styles from './ViewBar.module.css';

export const SORT_OPTIONS: Array<{ value: SortBy; label: TranslationPath }> = [
  { value: SortBy.LATEST, label: 'manage.sort.latest' },
  { value: SortBy.NAME, label: 'manage.sort.name' },
];

/** The pill row of the scene filters. */
export function Bar({ className, ...props }: ComponentProps<typeof FiltersBar>) {
  return (
    <FiltersBar
      {...props}
      className={cx(styles.bar, className)}
    />
  );
}
