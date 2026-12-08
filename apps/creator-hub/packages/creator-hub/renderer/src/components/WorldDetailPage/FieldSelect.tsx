import { cx } from '/@/lib/cx';
import { CheckIcon } from '/@/atoms/icons-material';
import { Select, type SelectProps } from '/@/atoms/Select';

import { ChevronDownIcon } from '../Icons';

import styles from './FieldSelect.module.css';

export { SelectOption } from '/@/atoms/Select';

export function FieldSelect<V extends string = string>(props: SelectProps<V>) {
  return (
    <Select
      modal
      lockScroll
      {...props}
      icon={props.icon ?? <ChevronDownIcon />}
      className={cx(styles.field, props.className)}
      menuClassName={cx(styles.menu, props.menuClassName)}
    />
  );
}

export function OptionCheck({ checked }: { checked: boolean }) {
  return <span className={styles.check}>{checked && <CheckIcon aria-hidden />}</span>;
}
