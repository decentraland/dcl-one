import { useId } from 'react';
import { cx } from '/@/lib/cx';
import Chip from '/@/atoms/Chip';
import { SelectOption } from '/@/atoms/Select';
import { CheckIcon, SearchIcon } from '/@/atoms/icons-material';

import { t } from '/@/modules/store/translation/utils';
import type { TranslationPath } from '/@/modules/store/translation/types';

import { useArrowKeyed } from '../Dropdown/useArrowKeyed';
import { ChevronDownIcon } from '../Icons';
import { Search } from '../Search';
import { ToolbarSelect } from '../ToolbarSelect';

import styles from './controls.module.css';

export type FilterOption<T> = { value: T; label: TranslationPath };

/** The value a pill press leaves selected: pressing the selected pill clears the filter. */
export function nextFilterValue<T>(current: T | undefined, pressed: T): T | undefined {
  return pressed === current ? undefined : pressed;
}

type SelectFieldProps<T extends string> = {
  label: TranslationPath;
  value: T;
  options: FilterOption<T>[];
  onChange: (value: T) => void;
};

/**
 * The filter-bar dropdown ("Sort by Newest"): the label and the value share one trigger, which
 * fills on hover and while open. The label names the list.
 */
export function SelectField<T extends string>({
  label,
  value,
  options,
  onChange,
}: SelectFieldProps<T>) {
  const labelId = useId();
  const { arrowKeyedClass, onKeyDownCapture, resetArrowKeyed } = useArrowKeyed();
  const labelOf = (selected: T) => t(options.find(option => option.value === selected)!.label);

  return (
    <div
      className={styles.field}
      onKeyDownCapture={onKeyDownCapture}
    >
      <ToolbarSelect
        className={styles.select}
        aria-labelledby={labelId}
        value={value}
        icon={<ChevronDownIcon />}
        renderValue={selected => (
          <span className={styles.selectText}>
            {/* Hidden from the value: it names the combobox through aria-labelledby. */}
            <span
              id={labelId}
              className={styles.fieldLabel}
              aria-hidden
            >
              {t(label)}
            </span>
            <span>{labelOf(selected)}</span>
          </span>
        )}
        onChange={onChange}
        onOpenChange={open => open && resetArrowKeyed()}
        menuClassName={cx(styles.menu, arrowKeyedClass)}
      >
        {options.map(option => (
          <SelectOption
            key={option.value}
            value={option.value}
            label={t(option.label)}
          >
            {option.value === value && <CheckIcon aria-hidden />}
            {t(option.label)}
          </SelectOption>
        ))}
      </ToolbarSelect>
    </div>
  );
}

/** The filter-bar search box, its icon at the start. */
export function SearchField({
  defaultValue,
  placeholder = 'manage.search',
  onSearch,
}: {
  defaultValue?: string;
  placeholder?: TranslationPath;
  onSearch: (query: string) => void;
}) {
  return (
    <Search
      className={styles.searchBox}
      type="search"
      placeholder={t(placeholder)}
      defaultValue={defaultValue}
      startAdornment={<SearchIcon aria-hidden />}
      endAdornment={null}
      inputProps={{ 'aria-label': t(placeholder) }}
      onChange={onSearch}
    />
  );
}

type FilterPillsProps<T extends string> = {
  label: TranslationPath;
  options: FilterOption<T>[];
  value?: T;
  onChange: (value: T | undefined) => void;
};

/** "Filter by" and its pills: one pill on at a time; pressing it again turns the filter off. */
export function FilterPills<T extends string>({
  label,
  options,
  value,
  onChange,
}: FilterPillsProps<T>) {
  const labelId = useId();

  return (
    <div
      className={styles.filter}
      role="group"
      aria-labelledby={labelId}
    >
      <span
        id={labelId}
        className={styles.filterLabel}
      >
        {t(label)}
      </span>
      <div className={styles.pills}>
        {options.map(option => (
          <Chip
            key={option.value}
            className={styles.pill}
            label={t(option.label)}
            size="medium"
            variant={option.value === value ? 'filled' : 'outlined'}
            aria-pressed={option.value === value}
            onClick={() => onChange(nextFilterValue(value, option.value))}
          />
        ))}
      </div>
    </div>
  );
}
